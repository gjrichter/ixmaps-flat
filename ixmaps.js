/**
 * ixmaps core library
 *
 * This file loads the initial ixmaps API and exposes the public surface.
 *
 * **User entry points:**
 * 1. `ixmaps.layer(szLayerName [, callback])` – define visualization themes (fluent builder).
 * 2. `ixmaps.Map(targetDiv, options [, callback])` – embed the map and optionally receive
 *    the map handle to load themes and control map features (fluent chaining or Promise).
 * 3. `ixmaps.init()` – explicitly load the full API (htmlgui_flat.js) before using Map.
 *
 * **Public API surface (what this file exposes):**
 * - `ixmaps` – global namespace; `version`, `JSON_Schema`, `init`, `Map`, `layer`, `Layer`, `theme`, `themeConstruct`, `MapBuilder`
 * - `ixmaps.Map(div, options, callback)` – returns a Proxy around MapBuilder (chainable or .then())
 * - `ixmaps.layer(szLayer, callback?)` – returns themeConstruct instance or layer definition JSON
 * - `ixmaps.Layer` – alias for `ixmaps.layer`
 * - `ixmaps.theme(szLayer)` – returns themeConstruct instance (used when `this.szMap` is set, e.g. inside embed)
 * - `ixmaps.themeConstruct` – constructor for layer/theme definition builder
 * - `ixmaps.MapBuilder` – internal builder used by Map(); documented for API clarity
 *
 * **File structure (for AI/navigation):**
 * - Lines ~16–64: ixmaps object, loadScript, base URL resolution for htmlgui_flat.js
 * - Lines ~66–127: Queuing mechanism comment, module state (_scriptLoadPromise, ensureMapInitialized, ixmaps.init)
 * - Lines ~154–391: MapBuilder class (queue-or-execute, chainable methods, then/catch)
 * - Lines ~394–539: window.ixmaps.Map – creates MapBuilder and wraps in Proxy for method validation
 * - Lines ~547–931: Theme Construct API (themeConstruct, data/binding/type/style/meta/define)
 * - Lines ~932–996: ixmaps.theme, ixmaps.layer, ixmaps.Layer
 */

// Define the ixmaps object
// This is the global object that will be used to access the ixmaps API

var ixmaps = {
    version: "1.0.42",
    JSON_Schema: "https://gjrichter.github.io/ixmaps/schema/ixmaps/v1.json"
};

// Warm the CDN/unpkg handshakes as early as possible (own origin + topojson-client host).
// Saves the TLS/DNS round-trip on the serial ixmaps.js -> htmlgui_flat -> resources chain.
(function () {
    try {
        var s = document.currentScript && document.currentScript.src;
        var origins = ["https://unpkg.com"];
        if (s) { origins.push(new URL(s).origin); }
        origins.forEach(function (href) {
            var l = document.createElement("link");
            l.rel = "preconnect"; l.href = href; l.crossOrigin = "anonymous";
            document.head.appendChild(l);
        });
    } catch (e) {}
})();

// --- init loading overlay: "life sign" during the ~init phase ---
// Scheduled when ixmaps.Map() is called; removed when the map is ready or errors.
// Wrapped in try/catch throughout: the overlay must never block or break init.
//
// Painting is deferred by __loadingShowDelay: on a fast (warm-cache) load the map
// becomes ready within that window, __hideLoadingOverlay cancels the pending paint,
// and the spinner never appears — avoiding a brief flash that would just switch to
// the framework's own data-load spinner. Only genuinely slow (cold) inits show it.
ixmaps.__loadingShowDelay = 250;
// Default text shown above the init spinner. Override per embed with the
// `loadingText` option: ixmaps.Map(div, { loadingText: "Caricamento mappa…" }, …).
// Pass "" to show the spinner with no text.
ixmaps.__loadingText = "Loading map…";
ixmaps.__showLoadingOverlay = function (div, text) {
    try {
        if (typeof document === "undefined") return;
        if (ixmaps.__loadingShowTimer || document.getElementById("ixmaps-loading")) return;
        var msg = (typeof text === "string") ? text : ixmaps.__loadingText;
        ixmaps.__loadingShowTimer = setTimeout(function () {
            ixmaps.__loadingShowTimer = null;
            ixmaps.__paintLoadingOverlay(div, msg);
        }, ixmaps.__loadingShowDelay);
    } catch (e) { /* never block init on the overlay */ }
};
ixmaps.__paintLoadingOverlay = function (div, text) {
    try {
        if (typeof document === "undefined") return;
        var host = (typeof div === "string") ? document.getElementById(div) : div;
        if (!host || document.getElementById("ixmaps-loading")) return;
        if (!document.getElementById("ixmaps-loading-kf")) {
            var st = document.createElement("style");
            st.id = "ixmaps-loading-kf";
            st.textContent = "@keyframes ixmaps-spin{to{transform:rotate(360deg)}}";
            document.head.appendChild(st);
        }
        var ov = document.createElement("div");
        ov.id = "ixmaps-loading";
        ov.className = "ixmaps-loading";
        ov.setAttribute("aria-busy", "true");
        // position:fixed and attached to <body>, NOT to the target div: ixmaps loads
        // mappage.html into the div via innerHTML during init (htmlgui_flat.js), which
        // would otherwise wipe this overlay ~2-3s in, long before the map is ready.
        ov.style.cssText = "position:fixed;z-index:9998;display:flex;flex-direction:column;" +
            "align-items:center;justify-content:center;gap:16px;background:#f7f7f5;" +
            "transition:opacity .4s ease;";
        // Match the framework's own ".spinner" element (ui/css/main.css) exactly so the
        // init spinner is identical to the data-load spinner: a 5x5 box stretched by
        // padding-top:30px into a #444 ellipse, spinning at 2s. Inlined because
        // main.css isn't loaded yet at this point in init. An optional message sits
        // above it (set via the `loadingText` option; textContent so it can't inject HTML).
        ov.innerHTML = '<div class="ixmaps-loading-text" style="font:14px/1.4 ' +
            "-apple-system,BlinkMacSystemFont,'Segoe UI',system-ui,sans-serif;" +
            'color:#444;text-align:center;max-width:80%"></div>' +
            '<div style="flex:0 0 auto;width:5px;height:5px;padding-top:30px;' +
            'border-radius:50%;border:2px solid #444;' +
            'animation:ixmaps-spin 2s linear infinite;"></div>';
        var txt = ov.querySelector(".ixmaps-loading-text");
        if (txt) {
            if (text) { txt.textContent = text; } else { txt.style.display = "none"; }
        }
        // Track the host div's box so the overlay covers exactly the map area. If
        // host has no real size yet — a cold-load race (its sizing CSS hasn't
        // applied) or a dead end (framework resources failed to load, so it never
        // will) — fall back to the full viewport immediately instead of painting a
        // 0-height box, which leaves the flexbox spinner/text with no room to
        // center in and pins them to the top for as long as host stays unsized.
        // The ResizeObserver below re-runs this the moment host gets a real box.
        var place = function () {
            var r = host.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) {
                ov.style.top = "0px"; ov.style.left = "0px";
                ov.style.width = window.innerWidth + "px"; ov.style.height = window.innerHeight + "px";
            } else {
                ov.style.top = r.top + "px"; ov.style.left = r.left + "px";
                ov.style.width = r.width + "px"; ov.style.height = r.height + "px";
            }
        };
        place();
        document.body.appendChild(ov);
        ixmaps.__loadingReposition = place;
        window.addEventListener("resize", place);
        // The host box at paint time isn't necessarily final (e.g. a flex/grid
        // parent still settling height), and window "resize" doesn't fire when
        // only the host changes size — that left the overlay stuck at a stale
        // (often too-short) box, reading as "pinned to the top" of the map area.
        // A ResizeObserver on the host itself keeps it in sync regardless of cause.
        try {
            if (typeof ResizeObserver !== "undefined") {
                ixmaps.__loadingResizeObserver = new ResizeObserver(place);
                ixmaps.__loadingResizeObserver.observe(host);
            }
        } catch (e) { /* never block init on the overlay */ }
        // Safety net: if "ready"/"error" never fire (upstream fatal), don't stick forever.
        ixmaps.__loadingTimer = setTimeout(function () { ixmaps.__hideLoadingOverlay(); }, 30000);
    } catch (e) { /* never block init on the overlay */ }
};
ixmaps.__hideLoadingOverlay = function () {
    try {
        // Cancel a pending paint: if the map readied before __loadingShowDelay elapsed,
        // the spinner never appears at all.
        if (ixmaps.__loadingShowTimer) { clearTimeout(ixmaps.__loadingShowTimer); ixmaps.__loadingShowTimer = null; }
        if (ixmaps.__loadingTimer) { clearTimeout(ixmaps.__loadingTimer); ixmaps.__loadingTimer = null; }
        if (ixmaps.__loadingReposition) {
            window.removeEventListener("resize", ixmaps.__loadingReposition);
            ixmaps.__loadingReposition = null;
        }
        if (ixmaps.__loadingResizeObserver) {
            ixmaps.__loadingResizeObserver.disconnect();
            ixmaps.__loadingResizeObserver = null;
        }
        var ov = document.getElementById("ixmaps-loading");
        if (!ov) return;
        ov.style.opacity = "0";
        setTimeout(function () { if (ov.parentNode) ov.parentNode.removeChild(ov); }, 450);
    } catch (e) {}
};

// Load a script (helper)
// This function loads a script from a given URL
// It returns a promise that resolves when the script is loaded
// It rejects if the script fails to load
// @param src - The URL of the script to load
// @returns A promise that resolves when the script is loaded
// @returns A promise that rejects if the script fails to load
function loadScript(src, timeoutMs) {
    return new Promise((resolve, reject) => {
        const script = document.createElement('script');
        let settled = false;
        // Single-exit guard: whichever of onload/onerror/timeout fires first wins;
        // the others (incl. a late onload after timeout) are ignored.
        const done = (fn, arg) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            fn(arg);
        };
        // onerror only fires on a *definitive* failure (404, blocked, offline). A
        // connection that opens and then stalls fires neither onload nor onerror,
        // which would otherwise leave this promise pending forever. The timeout
        // converts that silent hang into a rejection callers can handle.
        const timer = setTimeout(() => {
            script.remove(); // stop the zombie request and prevent a late onload
            done(reject, new Error("ixmaps: timed out loading " + src + " after " + (timeoutMs || 30000) + "ms"));
        }, timeoutMs || 30000);
        script.src = src;
        script.onload = () => done(resolve);
        script.onerror = () => done(reject, new Error("ixmaps: failed to load " + src));
        document.head.appendChild(script);
    });
}

// Define the script to load
// This is the script with the complete ixmaps API
let szScript2 = "ui/js/htmlgui_flat.js";

// Resolve the base URL for loading htmlgui_flat.js from the location of this script.
// We need the script that is actually executing (this file), not the first match in the DOM.
// If this script is in <head>, another script (e.g. CDN) might match "ixmaps.js" first and
// yield the wrong base, so we use document.currentScript when available. That way the script
// works in both <head> and <body>.
var _ixmapsScriptEl = typeof document !== "undefined" && document.currentScript;
if (_ixmapsScriptEl && _ixmapsScriptEl.src && _ixmapsScriptEl.src.indexOf("ixmaps.js") !== -1) {
    szScript2 = (_ixmapsScriptEl.src.split("ixmaps.js")[0]) + szScript2;
} else {
    // Fallback: first script whose src contains "ixmaps.js" (e.g. older browsers, or inline script)
    var scriptsA = document.querySelectorAll("script");
    for (var i = 0; i < scriptsA.length; i++) {
        var scr = scriptsA[i].getAttribute("src");
        if (scr && scr.indexOf("ixmaps.js") !== -1) {
            szScript2 = (scr.split("ixmaps.js")[0]) + szScript2;
            break;
        }
    }
}

// Create a promise that resolves when script2 is ready
// the ixmaps user has 2 options to load the ixmaps API:
// 1. load the ixmaps API directly
// 2. load the ixmaps API through a script tag
//
// The first option is to load the ixmaps API explicitly 
// and then load a map by calling ixmaps.Map
//
// The second option is to load the ixmaps API inplicity
// by calling ixmaps.map(div, options, callback)
// where div is the HTML element to load the map into
// options is an object with the options for the map
// callback is a function that will be called when the map is loaded
//
// The second option is the default option
// The first option is used when the ixmaps user wants to load the ixmaps API explicitly
// 
// different coding examples
// 
//  ixmaps.Map("map_div", {
//      mode: "pan"
//  }).then(map => map
//      .view([51.43209416269992, 19.80295632748655], 3.8)
//      .layer(world_grid)
//  );
//
//  ixmaps.Map("map_div", {
//      mode: "pan"
//  })
//  .view([51.43209416269992, 19.80295632748655], 3.8)
//  .layer(world_grid)
// 
//  let myMap = ixmaps.Map("map_div", {
//      mode: "pan"
//  });
//  myMap.view([51.43209416269992, 19.80295632748655], 3.8);
//  myMap.layer(world_grid);
//


window.ixmaps = ixmaps || {};

/**
 * Queuing Mechanism:
 * 
 * MapBuilder uses a queuing system to allow method chaining before the map is ready.
 * When chainable methods (view, layer, options, etc.) are called:
 * 
 * 1. If map is ready (this._ready && this._map):
 *    - Methods execute immediately via this._map[method].apply(this._map, args)
 * 
 * 2. If map is not ready:
 *    - Methods are queued in this._queue array as {method: string, args: Array}
 *    - Queue preserves call order
 * 
 * 3. When map becomes ready (in MapBuilder constructor callback):
 *    - _executeQueue() iterates through this._queue
 *    - Each queued method executes in strict order on the map instance
 *    - Queue is cleared after execution
 * 
 * This ensures fluent API calls work identically whether called before or after
 * map initialization, matching the Promise-based .then() API behavior.
 */

var _scriptLoadPromise = null;
var _scriptLoaded = false;
var _realMapFunction = null;

/**
 * Ensures the full ixmaps API (htmlgui_flat.js) is loaded. Resolves immediately if already loaded;
 * otherwise loads the script once and caches the promise. Used by Map and init.
 * @returns {Promise<void>} Resolves when the API is ready
 */
function ensureMapInitialized() {
    if (_scriptLoaded && _realMapFunction) {
        return Promise.resolve();
    }
    if (_scriptLoadPromise) {
        return _scriptLoadPromise;
    }
    _scriptLoadPromise = loadScript(szScript2).then(function() {
        _scriptLoaded = true;
        // Store reference to the real Map function from htmlgui_flat.js
        _realMapFunction = ixmaps.Map;
    }).catch(function(error) {
        // Clear the cached promise so a later ixmaps.Map()/init() can retry,
        // instead of every future call inheriting this one failure.
        _scriptLoadPromise = null;
        throw error;
    });
    return _scriptLoadPromise;
}

// first option: load the ixmaps API explicitly
window.ixmaps.init = function () {
    return ensureMapInitialized();
}
function _warnParam(method, message, value) {
    console.warn("ixmaps." + method + "(): " + message +
        (value !== undefined ? " \u2014 got: " + JSON.stringify(value) : ""));
}

function _isNum(v) {
    return Number.isFinite(Number(v));
}

// Single source of truth for the fluent chaining API surface.
// _queueOrExecute validates calls against the chainable methods; the Map() proxy
// additionally permits the Promise methods (then/catch). Keep this list in sync
// with the chainable methods defined on MapBuilder.prototype.
var _CHAINABLE_METHODS = [
    'view', 'center', 'zoom', 'layer', 'options', 'on', 'attribution',
    'require', 'local', 'legend'
];
var _PROMISE_METHODS = ['then', 'catch'];

/**
 * MapBuilder class for fluent API map configuration.
 * Provides a builder pattern that queues method calls until the map is initialized,
 * while also supporting the legacy Promise-based .then() pattern.
 * 
 * @class ixmaps.MapBuilder
 * @constructor
 * @param {string|HTMLElement} div - The target div element or its ID
 * @param {Object} options - Map configuration options
 * @param {Function} [callback] - Optional callback (legacy support)
 */
ixmaps.MapBuilder = function (div, options, callback) {
    var self = this;

    // Immediate visual feedback: the framework paints nothing into the target div
    // until the full init chain resolves (~several seconds on a cold CDN), so show
    // a spinner now and remove it on ready / error below.
    if (ixmaps.__showLoadingOverlay) { ixmaps.__showLoadingOverlay(div, options && options.loadingText); }

    // Properties
    this._queue = [];           // Array of pending method calls {method, args}
    this._map = null;           // Reference to actual map (null until ready)
    this._ready = false;        // Boolean flag indicating initialization complete
    this._error = null;         // Stores any error that occurred
    this._subscribers = [];     // [{resolve, reject}] pending .then()/.catch() handlers
    this._callback = callback;   // Legacy callback support
    this._projection = null;     // Store projection type for special handling
    
    // Start async initialization
    ensureMapInitialized().then(function() {
        // Use the stored reference to the real Map function from htmlgui_flat.js
        // This avoids calling our own wrapper recursively
        if (!_realMapFunction) {
            throw new Error("Map API not loaded correctly - _realMapFunction is null");
        }
        
        try {
            // _realMapFunction (ixmaps.embed) also returns a Promise that settles
            // in lockstep with the callback below. Errors are already reported via
            // the callback -> self._onError; silence this one so it doesn't also
            // surface as a duplicate "Uncaught (in promise)" console warning.
            var mapPromise = _realMapFunction(div, options, function(map, error) {
                if (!map) {
                    self._onError(error || new Error("Map initialization returned null/undefined"), 'initialization');
                    return;
                }
                
                self._map = map;
                self._ready = true;
                if (ixmaps.__hideLoadingOverlay) { ixmaps.__hideLoadingOverlay(div); }

                // Legacy callback is just one more "ready" listener - it must NOT
                // short-circuit the queue or the .then() subscribers (Bug A).
                if (self._callback) {
                    try {
                        self._callback(map);
                    } catch (callbackError) {
                        console.error("Error in Map callback:", callbackError);
                    }
                }

                // Flush the fluent chain queued before the map was ready.
                self._executeQueue();

                // Resolve every pending .then()/.catch() subscriber (Bug B).
                self._resolveSubscribers(map);
            });
            if (mapPromise && typeof mapPromise.catch === 'function') {
                mapPromise.catch(function() {});
            }
        } catch (mapError) {
            self._onError(mapError, 'Map creation');
        }
    }).catch(function(error) {
        self._onError(error, 'initialization');
    });
};

ixmaps.MapBuilder.prototype = {
    
    /**
     * Execute all queued method calls in strict order.
     * Stops execution on first error.
     * @private
     */
    _executeQueue: function() {
        // Execute queue immediately - callback is called when map is ready
        this._executeQueueNow();
    },
    
    /**
     * Actually execute the queued method calls.
     * @private
     */
    _executeQueueNow: function() {
        for (var i = 0; i < this._queue.length; i++) {
            var call = this._queue[i];
            try {
                // Check if method exists on the map
                if (typeof this._map[call.method] !== 'function') {
                    throw new Error("Method '" + call.method + "' does not exist on map object");
                }
                // Execute method exactly as it would be called in .then() callback
                this._map[call.method].apply(this._map, call.args);
            } catch (error) {
                this._onError(error, call.method);
                return; // Stop execution on error
            }
        }
        this._queue = [];
    },
    
    /**
     * Handle errors during queue execution or initialization.
     * Logs error message, stops queue, and rejects promise if applicable.
     * @private
     * @param {Error} error - The error that occurred
     * @param {string} methodName - Name of the method where error occurred
     */
    _onError: function(error, methodName) {
        this._error = error;
        var msg = "ixmaps.Map error in ." + methodName + "(): " + error.message;
        console.error(msg);
        if (ixmaps.__hideLoadingOverlay) { ixmaps.__hideLoadingOverlay(); }

        // Reject every pending .then()/.catch() subscriber.
        this._rejectSubscribers(error);
    },

    /**
     * Resolve and clear all pending .then()/.catch() subscribers with the map.
     * @private
     */
    _resolveSubscribers: function(map) {
        var subs = this._subscribers;
        this._subscribers = [];
        for (var i = 0; i < subs.length; i++) {
            subs[i].resolve(map);
        }
    },

    /**
     * Reject and clear all pending .then()/.catch() subscribers with the error.
     * @private
     */
    _rejectSubscribers: function(error) {
        var subs = this._subscribers;
        this._subscribers = [];
        for (var i = 0; i < subs.length; i++) {
            subs[i].reject(error);
        }
    },
    
    /**
     * Queue a method call or execute immediately if map is ready.
     * @private
     * @param {string} method - Method name to call
     * @param {Array} args - Arguments to pass to the method
     * @returns {ixmaps.MapBuilder} Returns self for chaining
     */
    _queueOrExecute: function(method, args) {
        if (this._error) {
            // Don't queue more calls if an error occurred
            return this;
        }
        
        // Supported chainable methods (single source of truth)
        var supportedMethods = _CHAINABLE_METHODS;

        // Check if method is supported by the chaining API
        if (supportedMethods.indexOf(method) === -1) {
            var error = new Error(
                "Method '" + method + "' is not supported by the fluent chaining API. " +
                "Supported methods: " + supportedMethods.join(', ') + ". " +
                "If you need to call this method, use the Promise-based API: " +
                "ixmaps.Map(...).then(map => map." + method + "(...))"
            );
            this._onError(error, method);
            return this;
        }
        
        if (this._ready && this._map) {
            // Map is ready, execute immediately
            try {
                if (typeof this._map[method] !== 'function') {
                    throw new Error("Method '" + method + "' does not exist on map object");
                }
                this._map[method].apply(this._map, args);
            } catch (error) {
                this._onError(error, method);
            }
        } else {
            // Map not ready, queue the call
            this._queue.push({ method: method, args: args });
        }
        return this;
    },
    
    // ==========================================
    // Chainable Methods
    // ==========================================
    
    /**
     * MapBuilder Chainable Methods
     * 
     * All chainable methods follow the same pattern:
     * 1. They accept method-specific parameters
     * 2. They call _queueOrExecute() which either:
     *    - Executes immediately if map is ready (this._ready && this._map)
     *    - Queues the call if map is not ready yet
     * 3. They return 'this' for method chaining
     * 
     * When the map becomes ready (after htmlgui_flat.js loads and initializes),
     * all queued methods are executed in strict order via _executeQueue().
     * This ensures fluent API calls work identically whether called before or
     * after the map is ready, matching the behavior of the Promise-based .then() API.
     */
    
    /**
     * Set the map view (center and zoom level).
     * Supports three signatures:
     * - view([lat, lng], zoom) - Array with coordinates and zoom as separate argument
     * - view({center: {lat, lng}, zoom: number}) - Object with center and zoom properties
     * - view({lat, lng, zoom: number}) - Flat object with lat, lng, and zoom at top level
     * @param {Array|Object} center - Center as [lat, lng], or {center: {lat, lng}, zoom}, or {lat, lng, zoom}
     * @param {number} [zoom] - Zoom level (if center is an array)
     * @returns {ixmaps.MapBuilder} Returns self for chaining
     * @example
     * map.view({ lat: 42.5, lng: 12.8, zoom: 6 });
     */
    view: function(center, zoom) {
        if (arguments.length === 0) {
            _warnParam('view', 'missing parameters');
        } else if (Array.isArray(center)) {
            if (center.length < 2) _warnParam('view', 'array must have at least 2 elements [lat, lng]', center);
            else if (!_isNum(center[0]) || !_isNum(center[1])) _warnParam('view', 'array elements must be numbers [lat, lng]', center);
            if (zoom !== undefined && !_isNum(zoom)) _warnParam('view', 'zoom must be a number', zoom);
        } else if (center && typeof center === 'object') {
            if (center.center != null && center.zoom !== undefined) {
                if (!_isNum(center.center.lat) || !_isNum(center.center.lng)) _warnParam('view', 'center.lat and center.lng must be numbers', center.center);
                if (!_isNum(center.zoom)) _warnParam('view', 'zoom must be a number', center.zoom);
            } else if ('lat' in center && 'lng' in center) {
                if (!_isNum(center.lat) || !_isNum(center.lng)) _warnParam('view', 'lat and lng must be numbers', center);
                if (center.zoom !== undefined && !_isNum(center.zoom)) _warnParam('view', 'zoom must be a number', center.zoom);
            } else {
                _warnParam('view', 'object must have {lat, lng, zoom} or {center: {lat, lng}, zoom}', center);
            }
        } else if (center != null) {
            _warnParam('view', 'expected [lat, lng], {lat, lng, zoom}, or {center: {lat, lng}, zoom}', center);
        }
        var args = Array.prototype.slice.call(arguments);
        return this._queueOrExecute('view', args);
    },
    
    /**
     * Set the map center (lat/lng) without changing zoom.
     * Accepts [lat, lng], { lat, lng }, or { center: { lat, lng } }.
     * @param {Array|Object} center - Center as [lat, lng] or { lat, lng } or { center: { lat, lng } }
     * @returns {ixmaps.MapBuilder} Returns self for chaining
     * @example
     * map.center({ lat: 42.5, lng: 12.8 });
     */
    center: function(center) {
        if (arguments.length === 0) {
            _warnParam('center', 'missing parameter');
        } else if (Array.isArray(center)) {
            if (center.length < 2) _warnParam('center', 'array must have at least 2 elements [lat, lng]', center);
            else if (!_isNum(center[0]) || !_isNum(center[1])) _warnParam('center', 'array elements must be numbers [lat, lng]', center);
        } else if (center && typeof center === 'object') {
            if (center.center != null) {
                if (!_isNum(center.center.lat) || !_isNum(center.center.lng)) _warnParam('center', 'center.lat and center.lng must be numbers', center.center);
            } else if ('lat' in center && 'lng' in center) {
                if (!_isNum(center.lat) || !_isNum(center.lng)) _warnParam('center', 'lat and lng must be numbers', center);
            } else {
                _warnParam('center', 'object must have {lat, lng} or {center: {lat, lng}}', center);
            }
        } else if (center != null) {
            _warnParam('center', 'expected [lat, lng], {lat, lng}, or {center: {lat, lng}}', center);
        }
        return this._queueOrExecute('center', Array.prototype.slice.call(arguments));
    },
    
    /**
     * Set the map zoom level without changing center.
     * @param {number} level - Zoom level
     * @returns {ixmaps.MapBuilder} Returns self for chaining
     * @example
     * map.zoom(6);
     */
    zoom: function(level) {
        if (arguments.length === 0) _warnParam('zoom', 'missing parameter');
        else if (!_isNum(level)) _warnParam('zoom', 'expected a number', level);
        return this._queueOrExecute('zoom', Array.prototype.slice.call(arguments));
    },
    
    /**
     * Add a layer/theme to the map.
     * Accepts either a layer name (string) for fluent definition, or a ready-made definition object.
     * @param {string|Object} layerDefOrName - Layer name (string) to start a fluent chain, or layer definition object (from ixmaps.layer().define())
     * @returns {ixmaps.MapBuilder|ixmaps.themeConstruct} If string: returns a layer builder with .data(), .binding(), .style(), .define(); .define() adds the layer and returns the map. If object: adds the layer and returns self.
     * @example
     * // Fluent: define layer from the map
     * map.layer("roads").data({url: "data.geojson", type: "geojson"}).binding({geo: "geometry"}).style({}).define();
     * @example
     * // Definition object (unchanged)
     * map.layer(ixmaps.layer("roads").data({url: "data.geojson", type: "geojson"}).define());
     */
    layer: function(layerDefOrName) {
        if (arguments.length === 0) _warnParam('layer', 'missing parameter');
        else if (typeof layerDefOrName !== 'string' && (typeof layerDefOrName !== 'object' || layerDefOrName === null)) _warnParam('layer', 'expected a string (layer name) or layer definition object', layerDefOrName);
        if (typeof layerDefOrName === 'string') {
            var lb = new ixmaps.themeConstruct(this.szMap, layerDefOrName);
            lb.__mapBuilder = this;
            var self = this;
            // In the fluent map context the terminal adds the layer to the map and
            // returns the builder. define/definition/json are documented aliases,
            // so all three must behave identically here (Bug D).
            var addToMap = function () {
                return self._queueOrExecute('layer', [this.def]);
            };
            lb.define = addToMap;
            lb.definition = addToMap;
            lb.json = addToMap;
            return lb;
        }
        return this._queueOrExecute('layer', [layerDefOrName]);
    },
    
    /**
     * Set map options.
     * @param {Object} opts - Map options
     * @returns {ixmaps.MapBuilder} Returns self for chaining
     */
    options: function(opts) {
        if (opts == null || typeof opts !== 'object' || Array.isArray(opts)) _warnParam('options', 'expected an object', opts);
        return this._queueOrExecute('options', [opts]);
    },
    
    /**
     * Register an event handler.
     * @param {string} event - Event name
     * @param {Function} handler - Event handler function
     * @returns {ixmaps.MapBuilder} Returns self for chaining
     */
    on: function(event, handler) {
        if (typeof event !== 'string') _warnParam('on', 'event name must be a string', event);
        if (typeof handler !== 'function') _warnParam('on', 'handler must be a function', handler);
        return this._queueOrExecute('on', [event, handler]);
    },
    
    /**
     * Set the map attribution text (displayed in the bottom left corner).
     * @param {string} text - Attribution text (can include HTML)
     * @returns {ixmaps.MapBuilder} Returns self for chaining
     */
    attribution: function(text) {
        if (typeof text !== 'string') _warnParam('attribution', 'expected a string', text);
        return this._queueOrExecute('attribution', [text]);
    },
    
    /**
     * Set legend content (HTML string or URL).
     * @param {string} legend - Legend HTML string or URL
     * @returns {ixmaps.MapBuilder} Returns self for chaining
     */
    legend: function(legend) {
        if (typeof legend !== 'string') _warnParam('legend', 'expected a string', legend);
        return this._queueOrExecute('legend', [legend]);
    },
    
    /**
     * Load an external JavaScript file before map initialization.
     * Can be called multiple times to load multiple scripts.
     * @param {string} scriptPath - Path or URL to the JavaScript file to load
     * @returns {ixmaps.MapBuilder} Returns self for chaining
     */
    require: function(scriptPath) {
        if (typeof scriptPath !== 'string') _warnParam('require', 'expected a string (script path or URL)', scriptPath);
        return this._queueOrExecute('require', [scriptPath]);
    },
    
    /**
     * Set a localized string translation.
     * Maps a global (original) string to a localized version.
     * Can be called multiple times to set multiple translations.
     * @param {string} szGlobal - The original/global string to translate
     * @param {string} szLocal - The localized translation
     * @returns {ixmaps.MapBuilder} Returns self for chaining
     */
    local: function(szGlobal, szLocal) {
        if (typeof szGlobal !== 'string') _warnParam('local', 'first argument (global string) must be a string', szGlobal);
        if (typeof szLocal !== 'string') _warnParam('local', 'second argument (local string) must be a string', szLocal);
        return this._queueOrExecute('local', [szGlobal, szLocal]);
    },
    
    // ==========================================
    // Promise Support (Legacy API)
    // ==========================================
    
    /**
     * Promise-style then() for legacy API support.
     * @param {Function} onFulfilled - Called when map is ready
     * @param {Function} [onRejected] - Called on error
     * @returns {Promise} Returns a Promise that resolves with the map
     */
    then: function(onFulfilled, onRejected) {
        var self = this;

        return new Promise(function(resolve, reject) {
            // Spec-correct: passing onRejected marks the error handled, so the
            // returned promise RESOLVES with the handler's result; it only rejects
            // if a handler itself throws (Bug C).
            function settle(map) {
                try {
                    resolve(onFulfilled ? onFulfilled(map) : map);
                } catch (error) {
                    reject(error);
                }
            }
            function fail(error) {
                if (onRejected) {
                    try {
                        resolve(onRejected(error));
                    } catch (handlerError) {
                        reject(handlerError);
                    }
                } else {
                    reject(error);
                }
            }

            if (self._ready && self._map) {
                settle(self._map);
            } else if (self._error) {
                fail(self._error);
            } else {
                // Independent subscriber: multiple .then()/.catch() before the map
                // is ready all fire (Bug B).
                self._subscribers.push({ resolve: settle, reject: fail });
            }
        });
    },
    
    /**
     * Promise-style catch() for error handling.
     * @param {Function} onRejected - Called on error
     * @returns {Promise} Returns a Promise
     */
    catch: function(onRejected) {
        return this.then(null, onRejected);
    }
};

/**
 * Main map entry point: creates a map in the given container with optional fluent chaining or Promise API.
 * Loads the full ixmaps API (htmlgui_flat.js) on first use. Returns a Proxy around MapBuilder so that
 * unsupported method names yield a clear error and list of supported methods instead of undefined.
 *
 * @function ixmaps.Map
 * @param {string|HTMLElement} div - Target container ID or element
 * @param {Object} options - Map options (e.g. mode: "pan")
 * @param {Function} [callback] - Optional legacy callback(map) when map is ready
 * @returns {Proxy<ixmaps.MapBuilder>} Proxy around MapBuilder; supports view, layer, options, on, attribution, require, local, legend, then, catch
 */
window.ixmaps.Map = function (div, options, callback) {
    var builder = new ixmaps.MapBuilder(div, options, callback);

    // Proxy permits the chainable methods plus the Promise methods (single source of truth)
    var supportedMethods = _CHAINABLE_METHODS.concat(_PROMISE_METHODS);

    // Proxy: intercept undefined property access to throw with supported-method list (AI/tooling-friendly)
    return new Proxy(builder, {
        get: function(target, prop) {
            // If property exists on target or its prototype, return it (normal behavior)
            // This includes all defined chainable methods and internal properties
            if (prop in target || (typeof prop === 'string' && typeof target[prop] !== 'undefined')) {
                return target[prop];
            }
            
            // If it's a Symbol or special property, return it from target
            if (typeof prop === 'symbol' || prop === 'constructor' || prop === 'toString' || prop === 'valueOf') {
                return target[prop];
            }
            
            // If it's an undefined method call, return a function that validates and throws
            if (typeof prop === 'string') {
                var error = new Error(
                    "Method '" + prop + "' is not supported by the fluent chaining API. " +
                    "Supported methods: " + supportedMethods.join(', ') + ". " +
                    "If you need to call this method, use the Promise-based API: " +
                    "ixmaps.Map(...).then(map => map." + prop + "(...))"
                );
                // Report via _onError (console) and throw. No alert(): a library must
                // not block the UI thread or break headless/AI/test usage.
                return function() {
                    target._onError(error, prop);
                    throw error;
                };
            }
            
            // For other properties, return undefined (normal JavaScript behavior)
            return undefined;
        }
    });
};

// log a message to the console
// this message is displayed when the ixmaps.js file is loaded
console.log("ixmaps.js loaded and waiting for initialization");


// -------------------------------------------------
//
// T H E M E   C O N S T R U C T   A P I
//
// -------------------------------------------------

/**
 * ixmaps API to define visualization layer
 * 
 * this api gives the user the possibility to define ixmaps themes (JSON)
 * with a convenient javascript api
 * 
 * ixmaps.Layer(layer_name)
 *    .data({})
 *    .binding({})
 *    .type(string)  
 *    .style({})
 *    .meta({}) 
 *    .define();  
 * 
 * will return a JSON object with the layer definition
 */

/**
 * Builder class for creating map layer/theme definitions.
 * Provides a fluent API for configuring data sources, visualization types, bindings, and styles.
 * 
 * @class ixmaps.themeConstruct
 * @constructor
 * @param {string} szMap - The map instance name (optional)
 * @param {string} szLayer - The layer name/identifier
 * 
 * @property {string} szMap - Map instance name
 * @property {Object} def - Layer definition object
 * @property {string} def.layer - Layer identifier
 * @property {Object} def.data - Data source configuration
 * @property {Object} def.style - Style/visualization configuration
 * @property {string} def.field - Field name for data binding
 */
ixmaps.themeConstruct = function (szMap, szLayer) {
    this.szMap = szMap;
    this.def = {};
    this.def.layer = szLayer || "generic";
    this.def.data = {};
    this.def.style = {
        type: "CHART|DOT",
        lookupfield: "geometry"
    };
    this.def.field = "$item$";
};
ixmaps.themeConstruct.prototype = {
    /**
     * Configures the data source for the layer.
     * 
     * @param {Object|string} [dataObj] - Data source configuration object or URL string
     * @param {string} [dataObj.url] - URL to data source (GeoJSON, TopoJSON, CSV, etc.)
     * @param {string} [dataObj.type] - Data type: "geojson"|"topojson"|"csv"|"json"|"kml"|"rss"|"ext"
     * @param {string} [dataObj.name] - Optional name for the data source
     * @param {Object} [dataObj.obj] - Inline data object (alternative to URL)
     * @param {Object} [dataObj.data] - Inline data (alias for obj; GeoJSON/array/table)
     * @param {string} [dataObj.ext] - External data source identifier
     * @param {string} [dataObj.query] - SQL query for database sources
     * @param {string} [szType] - Data type (if dataObj is a string URL)
     * @param {string} [szName] - Data source name (if dataObj is a string URL)
     * @returns {ixmaps.themeConstruct} Returns self for method chaining
     * 
     * @example
     * // Object configuration
     * layer.data({url: "https://example.com/data.geojson", type: "geojson"})
     * 
     * @example
     * // String URL with type parameter
     * layer.data("https://example.com/data.csv", "csv")
     */
    data: function (dataObj, szType, szName) {
        var szName = szName || "DBTABLE" + Math.floor(Math.random() * 100000000);
        this.def.data.name = szName;
        if (dataObj) {
            if (typeof (dataObj) == "string") {
                if (szType == "ext") {
                    this.def.data.ext = dataObj;
                    this.def.data.type = szType;
                } else {
                    this.def.data.url = dataObj;
                    this.def.data.type = szType;
                }
            } else {
                if (szType) {
                    this.def.data.obj = dataObj;
                    this.def.data.szType = szType;
                } else {
                    for (var i in dataObj) {
                        // Same tolerance as the dedicated .process() method: accept a
                        // literal function here too, not just a pre-stringified one.
                        this.def.data[i] = (i === 'process' && typeof dataObj[i] === 'function')
                            ? dataObj[i].toString() : dataObj[i];
                    }
                    // Support "data" as alias for "obj" (inline GeoJSON/array)
                    if (dataObj.data !== undefined) {
                        this.def.data.obj = dataObj.data;
                    }
                }

                if (dataObj.name) {
                    this.def.data.name = dataObj.name;
                }
                if (dataObj.url) {
                    this.def.data.type = szType || dataObj.type;
                    if (this.def.data.type && (this.def.data.type == "ext")) {
                        this.def.data.ext = dataObj.url;
                    } else {
                        this.def.data.url = dataObj.url;
                    }
                } else
                    if (dataObj.ext) {
                        this.def.data.ext = dataObj.ext;
                        this.def.data.type = szType || dataObj.type || "ext";
                    } else
                        if (dataObj.query) {
                            this.def.data.query = dataObj.query;
                            this.def.data.type = szType || dataObj.type || "ext";
                        } else {
                            this.def.data.type = szType || dataObj.type;
                            //ixmaps.setData(dataObj,{type:szType,name:szName});
                        }

            }
        } else {
            this.def.data.type = szType || "ext";
        }
        if (this.def.data.type && this.def.data.type.match(/geojson|topojson/i)) {
            this.def.style.lookupfield = "geometry";
            // GR 26.07.2026 only apply the default type if .type() hasn't already set one -
            // otherwise this clobbers modifiers like |SILENT set before .data() is called
            if (!this.def.style.type) {
                this.def.style.type = "FEATURES|NOLEGEND";
            }
        }
        return this;
    },
    /**
     * Set the data process/transform identifier for the layer.
     * @param {string} szProcess - Process name or identifier
     * @returns {ixmaps.themeConstruct} Returns self for chaining
     */
    process: function (szProcess) {
        this.def.data.process = typeof szProcess === 'function' ? szProcess.toString() : szProcess;
        return this;
    },
    /**
     * Set the data query (e.g. for external/DB sources).
     * @param {string} szQuery - Query string
     * @returns {ixmaps.themeConstruct} Returns self for chaining
     */
    query: function (szQuery) {
        this.def.data.query = szQuery;
        return this;
    },
    /**
     * Set the primary item/field name used for data binding (default "$item$").
     * @param {string} szName - Field name
     * @returns {ixmaps.themeConstruct} Returns self for chaining
     */
    field: function (szName) {
        this.def.field = szName;
        return this;
    },
    /**
     * Set the secondary field name (e.g. for 100% normalization).
     * @param {string} szName - Field name
     * @returns {ixmaps.themeConstruct} Returns self for chaining
     */
    field100: function (szName) {
        this.def.field100 = szName;
        return this;
    },
    /**
     * Set the lookup/join field for geometry or feature matching.
     * @param {string} szName - Field name (e.g. "geometry", "fid")
     * @returns {ixmaps.themeConstruct} Returns self for chaining
     */
    lookup: function (szName) {
        this.def.style.lookupfield = szName;
        return this;
    },
    /**
     * Alias for lookup: set the geometry/position field.
     * @param {string} szName - Field name
     * @returns {ixmaps.themeConstruct} Returns self for chaining
     */
    geo: function (szName) {
        this.def.style.lookupfield = szName;
        return this;
    },
    /**
     * Configures how data fields are bound to map features.
     * 
     * @param {Object} bObj - Binding configuration object
     * @param {string} [bObj.position] - Field name for geometry/position (e.g., "geometry", "fid")
     * @param {string} [bObj.geo] - Alias for position (geometry field)
     * @param {string} [bObj.georef] - Geographic reference field
     * @param {string} [bObj.id] - Unique identifier field (e.g., "fid")
     * @param {string} [bObj.value] - Value field for visualization (e.g., "Type", "Population")
     * @param {string} [bObj.size] - Size field for bubble/chart visualizations
     * @param {string} [bObj.lookup] - Lookup field for joining data
     * @param {string} [bObj.lookupfield] - Alias for lookup
     * @param {string} [bObj.item] - Item field identifier
     * @param {string} [bObj.itemfield] - Alias for item
     * @returns {ixmaps.themeConstruct} Returns self for method chaining
     * 
     * @example
     * layer.binding({
     *     position: "geometry",
     *     id: "fid",
     *     value: "Type"
     * })
     * 
     * @example
     * layer.binding({
     *     position: "fid",
     *     value: "Population",
     *     size: "Area"
     * })
     */
    binding: function (bObj) {
        this.def.binding = this.def.binding || {};
        for (var i in bObj) {
            this.def.binding[i] = bObj[i];
        }
        return this;
    },
    /**
     * Set bindings from encoding-style objects (field or raw value per key).
     * @param {Object} bObj - Keys are binding names; values are {field: string} or string
     * @returns {ixmaps.themeConstruct} Returns self for chaining
     */
    encoding: function (bObj) {
        this.def.binding = this.def.binding || {};
        for (var i in bObj) {
            this.def.binding[i] = bObj[i].field || bObj[i];
        }
        return this;
    },
    /**
     * Set a filter expression for the layer (e.g. to limit visible features).
     * @param {string} szFilter - Filter expression
     * @returns {ixmaps.themeConstruct} Returns self for chaining
     */
    filter: function (szFilter) {
        this.def.style = this.def.style || {};
        this.def.style.filter = szFilter;
        return this;
    },
    /**
     * Sets the visualization type and modifiers for the layer.
     * 
     * @param {string} szType - Layer type string with pipe-separated modifiers
     * 
     * **Base Types:**
     * - `"FEATURE"` - Feature layer (lines, polygons, points) - Note: Auto-converted to "FEATURES" for GeoJSON/TopoJSON
     * - `"FEATURES"` - Feature layer (plural form, used internally for GeoJSON/TopoJSON)
     * - `"CHOROPLETH"` - Color-coded areas by value
     * - `"CHART"` - Chart visualization
     * - `"DOT"` - Point markers
     * - `"BUBBLE"` - Bubble charts
     * - `"PIE"` - Pie charts
     * - `"BAR"` - Bar charts
     * 
     * **Modifiers (pipe-separated):**
     * - `"NOLEGEND"` - Hide legend
     * - `"CATEGORICAL"` - Categorical data (not numeric)
     * - `"EQUIDISTANT"` - Equal interval classification
     * - `"QUANTILE"` - Quantile classification
     * - `"NATURAL"` - Natural breaks classification
     * - `"AGGREGATE"` - Aggregate data
     * - `"ZOOMTO"` - Zoom to feature on click
     * - `"SIMPLELEGEND"` - Simple legend style
     * - `"SORT"` - Sort data
     * - `"DOWN"` - Sort descending
     * 
     * @returns {ixmaps.themeConstruct} Returns self for method chaining
     * 
     * @example
     * layer.type("FEATURE|NOLEGEND")
     * 
     * @example
     * layer.type("CHOROPLETH|CATEGORICAL")
     * 
     * @example
     * layer.type("CHART|BUBBLE|SIZEP4|AGGREGATE")
     */
    type: function (szType) {
        this.def.style.type = szType;
        return this;
    },
    /**
     * Configures visualization styles and appearance.
     * 
     * @param {Object} styleObj - Style configuration object
     * 
     * **Color Configuration:**
     * @param {string|Array<string>} [styleObj.colorscheme] - Color scheme:
     *   - String: "none" (no color), or named scheme like "tableau10", "viridis", "plasma", "magma", "batlow"
     *   - Array: [numberOfClasses, startColor, endColor, ...additionalColors]
     *     Example: ["5", "#FFFDD8", "#B5284B"] or ["#ce420a", "#85c9d6"]
     * 
     * **Visual Properties:**
     * @param {string|number} [styleObj.opacity] - Opacity (0-1 or "0.9")
     * @param {string|number} [styleObj.fillopacity] - Fill opacity
     * @param {string|number} [styleObj.stroke] - Stroke color (e.g., "RGB(80,80,80)", "#000000")
     * @param {string|number} [styleObj.strokeWidth] - Stroke width in pixels
     * @param {string|number} [styleObj.linewidth] - Line width (for line geometries)
     * 
     * **Data Display:**
     * @param {string|boolean} [styleObj.showdata] - Show data on click ("true"/"false")
     * @param {string} [styleObj.units] - Units for display (e.g., "km", "m", "%")
     * @param {string|number} [styleObj.scale] - Scale factor for charts/bubbles
     * 
     * **Values/Labels:**
     * @param {Array<string>} [styleObj.values] - Array of category values/labels
     *   Example: ["Main Road", "Secondary Road"]
     * 
     * **Other:**
     * @param {string} [styleObj.name] - Layer name/identifier
     * @param {string|number} [styleObj.refreshtimeout] - Refresh timeout in milliseconds
     * 
     * @returns {ixmaps.themeConstruct} Returns self for method chaining
     * 
     * @example
     * layer.style({
     *     colorscheme: ["#ce420a", "#85c9d6"],
     *     values: ["Main Road", "Secondary Road"],
     *     opacity: "0.9",
     *     stroke: "RGB(80,80,80)",
     *     strokeWidth: "1"
     * })
     * 
     * @example
     * layer.style({
     *     colorscheme: "none",
     *     linewidth: "5",
     *     showdata: "true"
     * })
     */
    style: function (styleObj) {
        this.def.style = this.def.style || {};
        for (var i in styleObj) {
            this.def.style[i] = styleObj[i];
        }
        return this;
    },
    /**
     * Sets metadata for the layer (title, description, splash screen, etc.).
     * 
     * @param {Object} styleObj - Metadata object
     * @param {string} [styleObj.title] - Layer title displayed in legend/info
     * @param {string} [styleObj.splash] - Loading message/splash text
     * @param {string} [styleObj.description] - Layer description
     * @param {string} [styleObj.author] - Author/attribution
     * @param {string} [styleObj.source] - Data source attribution
     * @returns {ixmaps.themeConstruct} Returns self for method chaining
     * 
     * @example
     * layer.meta({
     *     title: "Roads of the Roman Empire - Choropleth by Type",
     *     splash: "loading roads data ..."
     * })
     */
    meta: function (styleObj) {
        this.def.meta = this.def.meta || {};
        for (var i in styleObj) {
            this.def.meta[i] = styleObj[i];
        }
        return this;
    },
    /**
     * Set the layer title (displayed in legend/UI).
     * @param {string} szTitle - Title text
     * @returns {ixmaps.themeConstruct} Returns self for chaining
     */
    title: function (szTitle) {
        this.def.style.title = szTitle;
        return this;
    },

    // get the theme definition object (JSON)

    /**
     * Returns the layer definition object.
     * **Note:** `define()` is the recommended alias - it's more semantic and clearer.
     * Use this at the end of method chaining when not using the callback pattern.
     * 
     * @returns {Object} The complete layer definition object
     * 
     * @example
     * .layer(
     *     ixmaps.layer("roads")
     *     .data({url: "data.geojson", type: "geojson"})
     *     .style({colorscheme: "none"})
     *     .define()  // Returns the layer definition
     * )
     */
    definition: function () {
        return this.def;
    },
    /**
     * Returns the layer definition object. 
     * **Recommended:** Use this method at the end of method chaining.
     * More semantic and clearer than `json()` - describes what you're getting (a definition).
     * 
     * @returns {Object} The complete layer definition object
     * 
     * @example
     * .layer(
     *     ixmaps.layer("roads")
     *     .data({url: "data.geojson", type: "geojson"})
     *     .style({colorscheme: "none"})
     *     .define()  // Returns the layer definition
     * )
     */
    define: function () {
        return this.def;
    },
    /**
     * Alias for {@link ixmaps.themeConstruct#define}. Returns the layer definition object.
     * **Note:** `define()` is preferred for clarity - it's more semantic and self-documenting.
     * 
     * @returns {Object} The complete layer definition object
     */
    json: function () {
        return this.def;
    }
};
/**
 * Returns a themeConstruct instance bound to the current map context (this.szMap).
 * Use when defining layers from a context where the map is already set (e.g. inside ixmaps.embed).
 * For standalone layer definitions (e.g. passed to ixmaps.Map().layer(...)), use ixmaps.layer() instead.
 *
 * @function ixmaps.theme
 * @param {string} [szLayer] - Layer name/identifier
 * @returns {ixmaps.themeConstruct} New themeConstruct instance
 */
ixmaps.theme = function (szLayer) {
    return new ixmaps.themeConstruct(this.szMap, szLayer);
};

/**
 * Creates a new map layer with a fluent/builder API.
 * 
 * **Note:** This function uses `this.szMap` internally, so it's typically called within 
 * a map builder context (e.g., inside `ixmaps.embed()` callback).
 * 
 * @param {string} szLayer - The name/identifier of the layer (e.g., "roads", "cities")
 * @param {Function} [callback] - Optional callback function that receives the layer builder.
 *                                 If provided, the function is called with the builder and
 *                                 the layer definition JSON is returned.
 * @returns {ixmaps.themeConstruct|Object} 
 *   - If callback is provided: Returns the layer definition JSON object
 *   - If no callback: Returns a new themeConstruct instance for method chaining
 * 
 * @example
 * // Recommended: Without callback (more straightforward, linear flow)
 * .layer(
 *     ixmaps.layer("roads")
 *     .data({url: "data.geojson", type: "geojson"})
 *     .type("FEATURE|NOLEGEND")
 *     .binding({position: "geometry", id: "fid"})
 *     .style({colorscheme: "none", linewidth: "5"})
 *     .define()  // Returns the layer definition
 * )
 * 
 * @example
 * // Alternative: With callback (returns JSON automatically)
 * var layerDef = ixmaps.layer("roads", layer => layer
 *     .data({url: "data.geojson", type: "geojson"})
 *     .type("FEATURE|NOLEGEND")
 *     .style({colorscheme: "none"})
 * );
 */
ixmaps.layer = function (szLayer, callback) {
    if (callback) {
        var layer = new ixmaps.themeConstruct(this.szMap, szLayer);
        callback(layer);
        return layer.json();
    }
    return new ixmaps.themeConstruct(this.szMap, szLayer);
}

/**
 * Alias for {@link ixmaps.layer}. Same behaviour; use when "Layer" is preferred (e.g. to avoid conflicts with other APIs).
 * @function ixmaps.Layer
 * @param {string} [szLayer] - Layer name/identifier
 * @param {Function} [callback] - Optional callback(layerBuilder) that receives the builder; when used, returns layer definition JSON
 * @returns {ixmaps.themeConstruct|Object} themeConstruct instance or layer definition object if callback provided
 */
ixmaps.Layer = function (szLayer, callback) {
    return ixmaps.layer(szLayer, callback);
};



