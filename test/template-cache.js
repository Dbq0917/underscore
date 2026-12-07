(function() {
  var _ = typeof require == 'function' ? require('..') : window._;
  var templateSettings;

  QUnit.module('Template cache', {
    beforeEach: function() {
      templateSettings = _.clone(_.templateSettings);
      _.clearTemplateCache();
      _.configureTemplateCache({ max: 500 });
    },
    afterEach: function() {
      _.templateSettings = templateSettings;
      _.clearTemplateCache();
      _.configureTemplateCache({ max: 500 });
    }
  });

  QUnit.test('reuses the compiled function for the same template and parameters', function(assert) {
    var text = '<%= data.name %>-<%= data.value %>';
    var settings = { variable: 'data' };
    var first = _.template(text, settings);
    var second = _.template(text, settings);

    assert.strictEqual(first, second, 'same compiled function is returned on a hit');
    assert.strictEqual(first({ name: 'a', value: 1 }), 'a-1', 'cached template renders correctly');

    var stats = _.templateCacheStats();
    assert.strictEqual(stats.size, 1, 'one entry');
    assert.strictEqual(stats.compiles, 1, 'compiled exactly once');
    assert.strictEqual(stats.hits, 1, 'one cache hit');
    assert.strictEqual(stats.misses, 1, 'one cache miss');
  });

  QUnit.test('recognizes the same parameter set when key order differs', function(assert) {
    var text = '{{= a }}-{{= b }}';
    var delimiters = {
      evaluate: /{{([\s\S]+?)}}/g,
      interpolate: /{{=([\s\S]+?)}}/g,
      escape: /{{-([\s\S]+?)}}/g
    };
    var reorderedFirst = _.extend({}, delimiters, {
      b: 2,
      a: 1,
      nested: { y: 2, x: 1 }
    });
    var reorderedSecond = _.extend({}, delimiters, {
      a: 1,
      nested: { x: 1, y: 2 },
      b: 2
    });

    var first = _.template(text, reorderedFirst);
    var second = _.template(text, reorderedSecond);
    assert.strictEqual(first, second, 'reordered top-level and nested keys share one entry');
    assert.strictEqual(_.templateCacheStats().compiles, 1, 'only one compilation for the canonical set');

    var changed = _.template(text, _.extend({}, delimiters, { a: 1, b: 3 }));
    assert.notStrictEqual(changed, first, 'different content is a different entry');
    assert.strictEqual(_.templateCacheStats().compiles, 2, 'changed content compiles again');

    var arrayOrder = _.template(text, _.extend({}, delimiters, { list: [1, 2, 3] }));
    var arrayReordered = _.template(text, _.extend({}, delimiters, { list: [3, 2, 1] }));
    assert.notStrictEqual(arrayOrder, arrayReordered, 'array order is significant');
  });

  QUnit.test('canonical keys distinguish types and handle regex/date values', function(assert) {
    assert.strictEqual(_.stableKey({ a: 1 }), _.stableKey({ a: 1 }), 'same content');
    assert.notStrictEqual(_.stableKey({ a: 1 }), _.stableKey({ a: '1' }), 'number vs string');
    assert.strictEqual(
      _.stableKey({ r: /x/gi }),
      _.stableKey({ r: /x/gi }),
      'regex source/flags are canonical'
    );
    assert.notStrictEqual(
      _.stableKey({ r: /x/g }),
      _.stableKey({ r: /x/i }),
      'regex flags matter'
    );
    var date = new Date(1700000000000);
    assert.strictEqual(_.stableKey({ d: date }), _.stableKey({ d: new Date(1700000000000) }), 'dates by time');
  });

  QUnit.test('TemplateCache enforces a bounded LRU with least-recently-used eviction', function(assert) {
    var cache = new _.TemplateCache({ max: 3 });

    cache.compile('t0', {});
    cache.compile('t1', {});
    cache.compile('t2', {});
    cache.compile('t0', {}); // refresh t0 -> order t1, t2, t0
    cache.compile('t3', {}); // overflow evicts t1

    var snapshot = cache.snapshot();
    assert.strictEqual(snapshot.size, 3, 'size stays at the cap');
    assert.strictEqual(snapshot.evictions, 1, 'one eviction recorded');
    assert.notOk(cache.has('t1', {}), 'least recently touched t1 was evicted');
    assert.ok(cache.has('t0', {}), 'recently touched t0 retained');
    assert.ok(cache.has('t2', {}), 't2 retained');
    assert.ok(cache.has('t3', {}), 'newest t3 retained');

    cache.compile('t2', {}); // refresh t2 -> order t0, t3, t2
    cache.compile('t4', {}); // overflow evicts t0
    assert.notOk(cache.has('t0', {}), 't0 becomes oldest after t2 is touched');
    assert.ok(cache.has('t2', {}), 't2 retained after refresh');
    assert.ok(cache.has('t4', {}), 't4 retained');
    assert.strictEqual(cache.snapshot().evictions, 2, 'two evictions total');

    cache.clear();
    assert.strictEqual(cache.snapshot().size, 0, 'clear empties the index');
    assert.strictEqual(cache.snapshot().compiles, 0, 'clear resets counters');
  });

  QUnit.test('LRUCache refreshes recency on get and respects its cap', function(assert) {
    var lru = new _.LRUCache(2);
    lru.set('a', 1);
    lru.set('b', 2);
    assert.strictEqual(lru.get('a'), 1, 'get returns value');
    lru.set('c', 3); // b is now oldest because a was touched
    assert.strictEqual(lru.peek('b'), undefined, 'b evicted');
    assert.strictEqual(lru.peek('a'), 1, 'a kept');
    assert.strictEqual(lru.size, 2, 'cap respected');
    assert.strictEqual(lru.evictions, 1, 'eviction counter');
  });

  QUnit.test('the default _.template cache observes global templateSettings changes', function(assert) {
    var text = 'Hello {{= name }}';
    _.templateSettings = {
      evaluate: /{{([\s\S]+?)}}/g,
      interpolate: /{{=([\s\S]+?)}}/g,
      escape: /{{-([\s\S]+?)}}/g
    };
    var mustache = _.template(text);
    assert.strictEqual(mustache({ name: 'world' }), 'Hello world', 'custom delimiters compile and render');

    _.templateSettings = {
      evaluate: /<\?([\s\S]+?)\?>/g,
      interpolate: /<\?=([\s\S]+?)\?>/g,
      escape: /<\?-([\s\S]+?)\?>/g
    };
    var phpStyle = _.template('Hello <?= name ?>');
    assert.strictEqual(phpStyle({ name: 'there' }), 'Hello there', 'new settings produce a new compilation');

    var underNewDelimiters = _.template(text);
    assert.strictEqual(
      underNewDelimiters({ name: 'x' }),
      'Hello {{= name }}',
      'old delimiter syntax is literal under the new global settings (no stale cached function)'
    );
  });

  QUnit.test('failed compilations are not cached and keep their source error', function(assert) {
    var errorSource;
    try {
      _.template('<b><%= if x %></b>');
    } catch (error) {
      errorSource = error.source;
    }
    assert.ok(/__p/.test(errorSource || ''), 'syntax error carries the generated source');
    assert.strictEqual(_.templateCacheStats().size, 0, 'failed compilation is not stored');
  });

  QUnit.test('compiled templates keep their precompilation source', function(assert) {
    var compiled = _.template('<%= value %>');
    assert.strictEqual(typeof compiled.source, 'string', 'source is exposed for precompilation');
    assert.ok(compiled.source.indexOf('function(') === 0, 'source looks like a function');
    assert.strictEqual(compiled({ value: 42 }), '42', 'compiled template still runs');
  });
}());
