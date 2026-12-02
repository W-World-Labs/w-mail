/**
 * W-Radar Browser Runtime SDK with GEO attribution
 *
 * Sends runtime telemetry and privacy-reduced pageview/click events to W-Radar.
 */
(function () {
    'use strict';

    var SDK_VERSION = '1.5.27';
    var script = document.currentScript;
    var scriptUrl = script && script.src ? new URL(script.src, window.location.href) : null;
    var config = {
        enabled: script ? script.dataset.enabled !== 'false' : true,
        code: script ? script.dataset.code : null,
        endpoint: script ? (script.dataset.endpoint || (scriptUrl ? scriptUrl.origin : '')) : '',
        autoPage: script ? script.dataset.autoPage !== 'false' : true,
        trackClicks: script ? script.dataset.trackClicks !== 'false' : true,
        trackBehavior: script ? script.dataset.trackBehavior === 'true' : false,
        trackGeo: script ? script.dataset.trackGeo === 'true' : false,
        release: script ? (script.dataset.release || null) : null,
        environment: script ? (script.dataset.environment || null) : null,
        clientKind: script ? (script.dataset.clientKind || 'sdk') : 'sdk',
        platformWorkspaceId: script ? (script.dataset.workspaceId || null) : null,
        platformProjectId: script ? (script.dataset.projectId || null) : null,
        region: script ? (script.dataset.region || null) : null,
        allowUrlQuery: script ? script.dataset.allowUrlQuery === 'true' : false,
        trackPerformance: script ? script.dataset.trackPerformance !== 'false' : true,
        errorCapture: script ? script.dataset.errorCapture !== 'false' : true,
        captureGlobalErrors: script ? script.dataset.captureGlobalErrors !== 'false' : true,
        captureNetwork: script ? script.dataset.captureNetwork !== 'false' : true,
        captureConsole: script ? script.dataset.captureConsole === 'true' : false,
        // The project setting is authoritative; wait for its first confirmed value.
        feedback: false,
        feedbackPosition: script && script.dataset.feedbackPosition === 'top-right' ? 'top-right' : 'bottom-right',
        batchSize: 10,
        flushInterval: 5000,
        heartbeatIntervalMs: script && script.dataset.heartbeatIntervalMs === '0' ? 0 :
            Math.max(1000, Number(script && script.dataset.heartbeatIntervalMs) || 30000)
    };

    if (!config.enabled || !config.code) {
        var inactive = config.enabled ? 'degraded' : 'disabled';
        var noop = function () { return null; };
        window.Radar = {
            version: SDK_VERSION,
            ready: Promise.resolve({ status: inactive }),
            getStatus: function () { return { status: inactive, reason: config.enabled ? 'missing_tracking_code' : 'configured_off' }; },
            getConfig: function () { return { enabled: config.enabled, region: config.region }; },
            flush: function () { return Promise.resolve(false); },
            heartbeat: function () { return null; },
            trackSpan: function () { return null; },
            captureError: function () {}, captureException: function () {}, captureMessage: function () {},
            setBeforeSend: noop, track: noop, trackConversion: noop, page: noop, identify: noop, reset: noop,
            setConsent: noop, optOut: noop, setUser: noop, setErrorContext: noop, addBreadcrumb: noop,
            setFeedbackEnabled: noop, trackError: noop, getSession: noop, createErrorBoundary: noop,
            captureFeedback: function () { return Promise.reject(new Error('Feedback is disabled.')); }
        };
        if (config.enabled) console.warn('[Radar] Missing tracking code; telemetry is degraded.');
        return;
    }

    config.endpoint = String(config.endpoint || '').replace(/\/$/, '');
    config.region = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/.test(config.region || '') ? config.region : null;

    // The endpoint origin is fixed after this normalization — isRadarUrl
    // runs on every fetch the host page makes, so resolving config.endpoint
    // per call is per-request parse work for a constant.
    var endpointOrigin = null;
    try {
        endpointOrigin = new URL(config.endpoint, window.location.href).origin;
    } catch (_) {}

    var runtimeQueue = [];
    var runtimeSending = null;
    var recentErrors = [];
    var globalErrorContext = { tags: {}, context: {} };
    var telemetryStatus = 'initialized';
    var lastDegradedWarning = 0;
    var beforeSend = null;
    function deliveryStatus(status) {
        telemetryStatus = status;
        if (status === 'degraded' && Date.now() - lastDegradedWarning > 60000) {
            lastDegradedWarning = Date.now();
            console.warn('[Radar] Collector delivery degraded; application remains available.');
        }
    }
    var lastBehaviorPath = null;
    var behaviorCaptureInstalled = false;
    var feedbackHost = null;
    var feedbackSending = null;
    var feedbackConfigPending = null;
    // A tab may host several product tracking codes. Sessions belong to one
    // tracking code on the server, so never reuse another site's correlation ID.
    var sessionId = storedId(window.sessionStorage, 'radar_runtime_session:' + config.code, 'sess_');
    var visitorId = storedId(window.sessionStorage, 'radar_runtime_visitor:' + config.code, 'rv_');
    var geoConfigured = config.trackGeo;
    var geoVisit = null;

    function randomHex(length) {
        var bytes = new Uint8Array(Math.ceil(length / 2));
        if (window.crypto && window.crypto.getRandomValues) {
            window.crypto.getRandomValues(bytes);
        } else {
            for (var index = 0; index < bytes.length; index++) bytes[index] = Math.floor(Math.random() * 256);
        }
        return Array.prototype.map.call(bytes, function (value) {
            return value.toString(16).padStart(2, '0');
        }).join('').slice(0, length);
    }

    function storedId(storage, key, prefix) {
        try {
            var existing = storage.getItem(key);
            if (existing) return existing;
            var created = prefix + randomHex(24);
            storage.setItem(key, created);
            return created;
        } catch (_) {
            return prefix + randomHex(24);
        }
    }

    // privacyUrl's output depends only on the resolved input URL, and the
    // input is almost always the current page URL — memoize the last
    // (input, output) pair. SPA navigation changes window.location.href,
    // which changes the key, so a single-entry cache can't serve stale
    // URLs. runtimeEvent + session_info + fetch-error paths all pass
    // through here per event.
    var privacyUrlCacheInput = null;
    var privacyUrlCacheResult = null;
    function privacyUrl(value) {
        var input = value || window.location.href;
        if (input === privacyUrlCacheInput) return privacyUrlCacheResult;
        var result;
        try {
            var parsed = new URL(input, window.location.href);
            parsed.username = '';
            parsed.password = '';
            if (!config.allowUrlQuery) {
                parsed.search = '';
                parsed.hash = '';
            }
            result = parsed.href.slice(0, 2048);
        } catch (_) {
            result = String(value || '').split('?')[0].split('#')[0].slice(0, 2048);
        }
        privacyUrlCacheInput = input;
        privacyUrlCacheResult = result;
        return result;
    }

    function mergeObjects(base, extra) {
        var merged = {};
        var key;
        base = base || {};
        extra = extra || {};
        for (key in base) if (Object.prototype.hasOwnProperty.call(base, key)) merged[key] = base[key];
        for (key in extra) if (Object.prototype.hasOwnProperty.call(extra, key)) merged[key] = extra[key];
        return merged;
    }

    function addPlatformBindingHint(payload) {
        if (config.platformWorkspaceId) payload.platform_workspace_id = config.platformWorkspaceId;
        if (config.platformProjectId) payload.platform_project_id = config.platformProjectId;
        return payload;
    }

    // Runtime diagnostics need an origin, not document IDs, search terms or
    // credentials embedded in a page/resource path. Explicit behavior/GEO
    // events retain their separate consent-based, path-only contract.
    function runtimeUrl(value) {
        try { return new URL(value || window.location.href, window.location.href).origin; }
        catch (_) { return null; }
    }

    function diagnosticData(data) {
        var safe = {};
        data = data || {};
        ['duration_ms', 'start_time_ms', 'value', 'status_code', 'status', 'line', 'column'].forEach(function (key) {
            if (typeof data[key] === 'number' && Number.isFinite(data[key])) safe[key] = data[key];
        });
        ['slow_trace', 'third_party'].forEach(function (key) {
            if (typeof data[key] === 'boolean') safe[key] = data[key];
        });
        ['trace_id', 'span_id', 'parent_span_id'].forEach(function (key) {
            if (/^[a-f0-9]{16,32}$/.test(data[key] || '')) safe[key] = data[key];
        });
        if (/^00-[a-f0-9]{32}-[a-f0-9]{16}-0[01]$/.test(data.traceparent || '')) safe.traceparent = data.traceparent;
        if (/^(ok|error|unset)$/.test(data.status || '')) safe.status = data.status;
        if (/^(client|server|internal|producer|consumer)$/.test(data.span_kind || '')) safe.span_kind = data.span_kind;
        if (/^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(data.method || '')) safe.method = data.method;
        if (data.lifecycle === 'heartbeat') safe.lifecycle = 'heartbeat';
        return safe;
    }

    function sanitizePayload(payload, kind) {
        if (kind === 'error') {
            payload.platform = 'web';
            payload.runtime = 'browser';
            payload.release = config.release;
            payload.environment = config.environment;
            payload.severity = /^(debug|info|warning|error|fatal)$/.test(payload.severity || '') ? payload.severity : 'error';
            var context = diagnosticData(payload.context);
            var errorKind = payload.tags && payload.tags.error_kind;
            if (!/^(javascript|promise|resource|network|console|exception|message|manual)$/.test(errorKind || '')) errorKind = 'manual';
            payload.message = errorKind === 'network' && typeof context.status === 'number' ?
                'HTTP ' + context.status : 'Browser ' + errorKind + ' error';
            if (!/^(Error|TypeError|RangeError|ReferenceError|SyntaxError|URIError|EvalError|AggregateError)$/.test(payload.exception_type || '')) payload.exception_type = 'Error';
            payload.stack = null;
            payload.screen = null;
            payload.user_agent = null;
            payload.breadcrumbs = [];
            payload.tags = { error_kind: errorKind };
            if (config.region) payload.tags.region = config.region;
            payload.context = context;
            payload.url = runtimeUrl(payload.url);
        } else {
            payload.events.forEach(function (event) {
                if (event.type === 'performance_span' || event.type === 'web_vital' || event.type === 'long_task') {
                    event.data = diagnosticData(event.data);
                    if (config.region) event.data.region = config.region;
                    event.url = runtimeUrl(event.url);
                    // Only fixed diagnostic names survive; application span
                    // names may contain customer IDs, prompts or documents.
                    event.name = event.type === 'web_vital' && /^(LCP|CLS_delta|FID)$/.test(event.name) ? event.name : event.type;
                    if (event.type === 'performance_span') {
                        event.name = event.data.lifecycle === 'heartbeat' ? 'lifecycle.heartbeat' : event.name;
                        event.data.span_name = event.data.lifecycle === 'heartbeat' ? 'lifecycle.heartbeat' : 'browser.operation';
                        event.data.service_name = config.clientKind;
                        event.data.runtime = 'browser';
                    }
                }
            });
            payload.session_info.url = runtimeUrl(payload.session_info.url);
        }
        return payload;
    }

    function preparePayload(payload, kind) {
        payload = sanitizePayload(payload, kind);
        if (!beforeSend) return payload;
        // The hook may only further reduce the already-safe payload. A final
        // pass prevents raw context or error strings being reintroduced.
        try {
            var result = beforeSend(JSON.parse(JSON.stringify(payload)), { kind: kind });
            if (result === null || result === false) return null;
            if (!result || typeof result !== 'object') return payload;
            // Intersect with the safe original: the hook can remove fields,
            // not add data or change project ownership/correlation IDs.
            function reduce(original, reduced) {
                if (original === null || typeof original !== 'object') return reduced === '[redacted]' ? '[redacted]' : original;
                if (Array.isArray(original)) return original.reduce(function (items, value, index) {
                    if (reduced && index in reduced) items.push(reduce(value, reduced[index]));
                    return items;
                }, []);
                var safe = {};
                Object.keys(original).forEach(function (key) {
                    if (reduced && Object.prototype.hasOwnProperty.call(reduced, key)) safe[key] = reduce(original[key], reduced[key]);
                });
                return safe;
            }
            var safe = reduce(payload, result);
            ['code', 'session_id', 'visitor_id', 'platform_workspace_id', 'platform_project_id'].forEach(function (key) {
                if (payload[key] !== undefined) safe[key] = payload[key];
            });
            if (kind === 'runtime') {
                // These protocol containers are required by the collector.
                safe.events = safe.events || [];
                safe.session_info = safe.session_info || {};
            }
            return safe;
        } catch (_) { return payload; }
    }

    function runtimeEvent(type, name, data, url) {
        var event = { type: type, name: name, url: privacyUrl(url || window.location.href), data: data || {}, ts: Date.now() };
        Object.defineProperty(event, '__attempts', { value: 0, writable: true });
        runtimeQueue.push(event);
        if (runtimeQueue.length >= config.batchSize) flushRuntime();
    }

    function referrerOrigin() {
        try {
            var referrer = new URL(document.referrer);
            if (!/^https?:$/.test(referrer.protocol) || referrer.origin === window.location.origin) return null;
            // Only an origin is needed for source classification. Never collect
            // prompts, query strings, fragments, or referrer credentials.
            return referrer.origin;
        } catch (_) { return null; }
    }

    function queueGeoVisit() {
        if (!config.trackGeo) return;
        if (!geoVisit) {
            var key = 'radar_geo_visit:' + config.code;
            try {
                var previous = JSON.parse(window.sessionStorage.getItem(key) || 'null');
                if (previous && previous.session_id === sessionId &&
                    typeof previous.observed_at === 'string' &&
                    typeof previous.landing_url === 'string' &&
                    Number.isFinite(Date.parse(previous.observed_at))) geoVisit = previous;
            } catch (_) {}
            if (!geoVisit) geoVisit = {
                session_id: sessionId,
                observed_at: new Date().toISOString(),
                landing_url: behaviorUrl(window.location.href),
                referrer_origin: referrerOrigin()
            };
            // Tab-scoped first-touch evidence survives reloads and request retries.
            // It does not identify a visitor across devices or claim a new source
            // on internal navigation. The server applies the configured window.
            try { window.sessionStorage.setItem(key, JSON.stringify(geoVisit)); } catch (_) {}
        }
        runtimeEvent('geo_visit', 'geo_visit', {
            observed_at: geoVisit.observed_at,
            referrer_origin: geoVisit.referrer_origin
        }, geoVisit.landing_url);
    }

    function trackConversion(name, options) {
        if (!config.trackGeo || typeof name !== 'string' || !/^[A-Za-z0-9_.:-]{1,80}$/.test(name)) return null;
        options = options || {};
        var id = options.id || options.conversion_id || 'conv_' + randomHex(32);
        if (typeof id !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(id)) return null;
        var value = options.value;
        if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1e12)) return null;
        var currency = options.currency === undefined ? null : String(options.currency).toUpperCase();
        if (currency !== null && !/^[A-Z]{3}$/.test(currency)) return null;
        queueGeoVisit();
        runtimeEvent('conversion', name, {
            conversion_id: id,
            occurred_at: options.occurred_at || new Date().toISOString(),
            value: value === undefined ? null : value,
            currency: currency
        }, behaviorUrl(window.location.href));
        // This is a queue receipt, not proof of a completed sale or accepted write.
        // Applications should use an opaque business ID for retry deduplication.
        return id;
    }

    function behaviorUrl(value) {
        try {
            var parsed = new URL(value || window.location.href, window.location.href);
            return (parsed.origin + parsed.pathname).slice(0, 2048);
        } catch (_) {
            return String(value || '').split('?')[0].split('#')[0].slice(0, 2048);
        }
    }

    function pageview(path) {
        if (!config.trackBehavior) return;
        var url = behaviorUrl(path);
        lastBehaviorPath = url;
        runtimeEvent('pageview', 'pageview', {}, url);
    }

    function installBehaviorCapture() {
        if (!config.trackBehavior || behaviorCaptureInstalled) return;
        behaviorCaptureInstalled = true;
        if (config.autoPage) pageview(window.location.href);
        function pageviewAfterNavigation() {
            var url = behaviorUrl(window.location.href);
            if (config.autoPage && url !== lastBehaviorPath) pageview(url);
        }
        window.addEventListener('popstate', pageviewAfterNavigation);
        window.addEventListener('hashchange', pageviewAfterNavigation);
        ['pushState', 'replaceState'].forEach(function (method) {
            var original = window.history[method];
            if (typeof original !== 'function' || original.__radarBehaviorWrapped) return;
            var wrapped = function () {
                var result = original.apply(this, arguments);
                pageviewAfterNavigation();
                return result;
            };
            wrapped.__radarBehaviorWrapped = true;
            window.history[method] = wrapped;
        });
        if (config.trackClicks) document.addEventListener('click', function (event) {
            if (!config.trackBehavior) return;
            var target = event.target && event.target.closest
                ? event.target.closest('a,button,[role="button"]') : null;
            if (!target) return;
            var role = target.getAttribute('role');
            var commonRoles = ['button', 'link', 'menuitem', 'tab', 'checkbox', 'radio', 'switch'];
            runtimeEvent('click', 'ui_click', {
                target_tag: String(target.tagName || '').toLowerCase(),
                target_role: commonRoles.indexOf(role) >= 0 ? role : null
            }, behaviorUrl(window.location.href));
        }, true);
    }

    function flushRuntime(options) {
        options = options || {};
        if (runtimeSending) {
            // A conversion can arrive while another telemetry batch is sending.
            // Wait for that write, then send the queued batch before acknowledging
            // an explicit flush (for example, immediately before navigation).
            return runtimeSending.then(function (sent) {
                if (!sent || runtimeQueue.length === 0) return sent;
                return flushRuntime(options);
            });
        }
        if (runtimeQueue.length === 0) return Promise.resolve(false);
        var events = runtimeQueue.splice(0, config.batchSize);
        var payload = addPlatformBindingHint({
            code: config.code,
            session_id: sessionId,
            visitor_id: visitorId,
            events: events,
            session_info: {
                client_kind: config.clientKind,
                client_version: SDK_VERSION,
                release: config.release,
                environment: config.environment,
                url: privacyUrl(window.location.href)
            }
        });
        payload = preparePayload(payload, 'runtime');
        if (!payload) return Promise.resolve(false);
        var controller = new AbortController();
        var timer = window.setTimeout(function () { controller.abort(); }, 12000);
        runtimeSending = window.fetch(config.endpoint + '/collect', {
            method: 'POST', credentials: 'omit', referrerPolicy: 'no-referrer', keepalive: !!options.keepalive,
            signal: controller.signal,
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
        }).then(function (response) {
            if (!response.ok) throw new Error('radar_runtime_' + response.status);
            return response.json().catch(function () { return null; }).then(function (ack) {
                if (ack && (ack.success === false || ack.events_received === 0)) throw new Error('radar_runtime_not_accepted');
                deliveryStatus('active');
                return true;
            });
        }).catch(function () {
            deliveryStatus('degraded');
            var retry = events.filter(function (event) {
                event.__attempts += 1;
                return event.__attempts <= 2;
            });
            runtimeQueue = retry.concat(runtimeQueue).slice(0, 100);
            return false;
        }).finally(function () { window.clearTimeout(timer); runtimeSending = null; });
        return runtimeSending;
    }

    function shouldReportError(message) {
        var now = Date.now();
        var key = String(message || '').slice(0, 160);
        recentErrors = recentErrors.filter(function (entry) { return now - entry.ts < 5000; });
        if (recentErrors.some(function (entry) { return entry.key === key; })) return false;
        recentErrors.push({ key: key, ts: now });
        return true;
    }

    function sendErrorCapture(errorData) {
        if (!config.errorCapture || !shouldReportError(errorData.type + ':' + errorData.message)) return;
        var payload = addPlatformBindingHint({
            code: config.code, session_id: sessionId, visitor_id: visitorId,
            platform: errorData.platform || 'web', runtime: errorData.runtime || 'browser',
            release: errorData.release || config.release, environment: errorData.environment || config.environment,
            message: String(errorData.message || 'Unknown error').slice(0, 4000),
            exception_type: errorData.name || errorData.type || null,
            stack: errorData.stack ? String(errorData.stack).slice(0, 10000) : null,
            handled: errorData.handled === true, severity: errorData.severity || 'error',
            url: privacyUrl(errorData.url || window.location.href), screen: errorData.screen || document.title || null,
            user_agent: navigator.userAgent, breadcrumbs: errorData.breadcrumbs || window._radarBreadcrumbs || [],
            tags: { error_kind: errorData.type === 'console.error' ? 'console' : errorData.type },
            context: mergeObjects(globalErrorContext.context, errorData.context || {}), timestamp: Date.now()
        });
        payload = preparePayload(payload, 'error');
        if (!payload) return;
        var body = JSON.stringify(payload);
        var url = config.endpoint + '/errors/capture';
        var controller = new AbortController();
        var timer = window.setTimeout(function () { controller.abort(); }, 12000);
        try {
            // Beacon cannot omit collector-origin cookies. Keep every ingest
            // path credentialless, including navigation-time error reports.
            window.fetch(url, {
                method: 'POST', credentials: 'omit', referrerPolicy: 'no-referrer', keepalive: true, signal: controller.signal,
                headers: { 'Content-Type': 'application/json' }, body: body
            }).then(function (response) {
                deliveryStatus(response.ok ? 'active' : 'degraded');
            }).catch(function () { deliveryStatus('degraded'); })
                .finally(function () { window.clearTimeout(timer); });
        } catch (_) { window.clearTimeout(timer); deliveryStatus('degraded'); }
    }

    function trackEnhancedError(type, message, context) {
        context = context || {};
        sendErrorCapture({
            type: type, message: message, url: context.url || window.location.href,
            platform: context.platform || 'web', runtime: context.runtime || 'browser',
            release: context.release || config.release, environment: context.environment || config.environment,
            name: context.name || null, stack: context.stack || null, handled: context.handled === true,
            severity: context.severity || 'error', breadcrumbs: context.breadcrumbs || window._radarBreadcrumbs || [],
            tags: context.tags || null, context: context.context || context
        });
    }

    function isRadarUrl(value) {
        if (endpointOrigin === null) return false;
        try {
            var parsed = new URL(typeof value === 'string' ? value : value.url, window.location.href);
            return parsed.origin === endpointOrigin &&
                (parsed.pathname === '/collect' || parsed.pathname.indexOf('/collect/') === 0 ||
                 parsed.pathname === '/errors/capture' || parsed.pathname.indexOf('/errors/capture/') === 0);
        } catch (_) { return false; }
    }

    function installErrorCapture() {
        if (config.captureGlobalErrors) window.addEventListener('error', function (event) {
            var target = event.target || event.srcElement;
            if (target && target !== window && (target.src || target.href)) {
                var src = target.src || target.href;
                var thirdParty = false;
                try {
                    var parsedResourceUrl = new URL(src, window.location.href);
                    thirdParty = parsedResourceUrl.origin !== window.location.origin;
                } catch (_) {}
                trackEnhancedError('resource', 'Failed to load ' + String(target.tagName || 'resource').toLowerCase(), {
                    context: { resourceUrl: privacyUrl(src), third_party: thirdParty },
                    handled: thirdParty, severity: thirdParty ? 'warning' : 'error'
                });
                return;
            }
            trackEnhancedError('javascript', event.message || 'Unknown browser error', {
                name: event.error && event.error.name, stack: event.error && event.error.stack,
                url: event.filename || window.location.href,
                context: { line: event.lineno || null, column: event.colno || null },
                handled: false, severity: 'error'
            });
        }, true);
        if (config.captureGlobalErrors) window.addEventListener('unhandledrejection', function (event) {
            var reason = event.reason;
            trackEnhancedError('promise', 'Unhandled Promise Rejection: ' + (reason && reason.message ? reason.message : String(reason || 'Unknown')), {
                stack: reason && reason.stack, handled: false, severity: 'error'
            });
        });

        if (config.captureNetwork && window.fetch) {
            var originalFetch = window.fetch;
            window.fetch = function (input, options) {
                var startedAt = Date.now();
                if (isRadarUrl(input)) return originalFetch.apply(this, arguments);
                return originalFetch.apply(this, arguments).then(function (response) {
                    if (!response.ok && response.status !== 401 && response.status !== 403) {
                        trackEnhancedError('network', 'HTTP ' + response.status, {
                            context: { method: options && options.method || 'GET', status: response.status,
                                url: privacyUrl(typeof input === 'string' ? input : input.url), duration_ms: Date.now() - startedAt },
                            handled: true, severity: response.status >= 500 ? 'error' : 'warning'
                        });
                    }
                    return response;
                }).catch(function (error) {
                    trackEnhancedError('network', 'Fetch failed', {
                        stack: error && error.stack,
                        context: { method: options && options.method || 'GET',
                            url: privacyUrl(typeof input === 'string' ? input : input.url), duration_ms: Date.now() - startedAt },
                        handled: false, severity: 'error'
                    });
                    throw error;
                });
            };
        }

        if (config.captureConsole && window.console && console.error) {
            var originalConsoleError = console.error;
            console.error = function () {
                var args = Array.prototype.slice.call(arguments);
                var message = args.map(String).join(' ');
                if (message.indexOf('[Radar]') === -1) trackEnhancedError('console.error', message, { handled: true, severity: 'error' });
                originalConsoleError.apply(console, arguments);
            };
        }
    }

    function installPerformanceCapture() {
        if (!config.trackPerformance || !window.PerformanceObserver) return;
        function observe(type, callback, options) {
            try {
                var observer = new PerformanceObserver(function (list) { list.getEntries().forEach(callback); });
                observer.observe(options || { type: type, buffered: true });
            } catch (_) {}
        }
        observe('largest-contentful-paint', function (entry) { runtimeEvent('web_vital', 'LCP', { value: Math.round(entry.startTime) }); });
        observe('layout-shift', function (entry) { if (!entry.hadRecentInput) runtimeEvent('web_vital', 'CLS_delta', { value: entry.value }); });
        observe('first-input', function (entry) { runtimeEvent('web_vital', 'FID', { value: Math.round(entry.processingStart - entry.startTime) }); });
        observe('longtask', function (entry) {
            runtimeEvent('long_task', 'long_task', { duration_ms: Math.round(entry.duration), start_time_ms: Math.round(entry.startTime) });
        });
    }

    function trackSpan(payload) {
        payload = payload || {};
        var spanName = payload.span_name || payload.name;
        var durationMs = payload.duration_ms !== undefined ? payload.duration_ms : payload.durationMs;
        if (!spanName || durationMs === undefined) return null;
        var traceId = payload.trace_id || randomHex(32);
        var spanId = payload.span_id || randomHex(16);
        runtimeEvent('performance_span', spanName, mergeObjects(payload.data || {}, {
            trace_id: traceId, span_id: spanId, parent_span_id: payload.parent_span_id || null,
            traceparent: payload.traceparent || ('00-' + traceId + '-' + spanId + '-01'),
            span_name: spanName, span_kind: payload.span_kind || 'client',
            start_time_ms: payload.start_time_ms || Date.now() - Number(durationMs || 0),
            duration_ms: Number(durationMs), status: payload.status || 'ok',
            service_name: payload.service_name || payload.serviceName || config.clientKind || 'web',
            runtime: payload.runtime || 'browser', release: payload.release || config.release,
            environment: payload.environment || config.environment, slow_trace: !!payload.slow_trace
        }), payload.url);
        return spanId;
    }

    function captureFeedback(message) {
        if (!config.feedback) return Promise.reject(new Error('Feedback is disabled.'));
        message = typeof message === 'string' ? message.trim() : '';
        if (!message || message.length > 4000 || message.indexOf('\0') !== -1) {
            return Promise.reject(new Error('Feedback must contain 1–4000 characters.'));
        }
        if (feedbackSending) return Promise.reject(new Error('Feedback is already being sent.'));
        var controller = new AbortController();
        var timer = window.setTimeout(function () { controller.abort(); }, 12000);
        var payload = addPlatformBindingHint({
            code: config.code, session_id: sessionId, visitor_id: visitorId,
            events: [{ type: 'feedback', name: 'user_feedback', url: behaviorUrl(window.location.href),
                data: { message: message, release: config.release, environment: config.environment }, ts: Date.now() }],
            session_info: { client_kind: config.clientKind, client_version: SDK_VERSION,
                release: config.release, environment: config.environment, url: behaviorUrl(window.location.href) }
        });
        // Keep user submissions out of the telemetry queue: no silent retries,
        // and only a confirmed durable write may clear the user's draft.
        feedbackSending = Promise.resolve().then(function () {
            return window.fetch(config.endpoint + '/collect', {
                method: 'POST', credentials: 'omit', referrerPolicy: 'no-referrer', signal: controller.signal,
                headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
            });
        }).then(function (response) {
            return response.json().then(function (result) {
                if (!response.ok) {
                    if (response.status === 403 && result.error === 'feedback_disabled') {
                        config.feedback = false;
                        renderFeedbackWidget();
                    }
                    throw new Error('Feedback submission failed.');
                }
                return result;
            });
        }).then(function (result) {
            if (result.success !== true || result.feedback_events_inserted !== 1) throw new Error('Feedback was not saved.');
            return true;
        }).finally(function () {
            window.clearTimeout(timer);
            feedbackSending = null;
        });
        return feedbackSending;
    }

    function refreshFeedbackConfig() {
        if (window.Radar !== radarApi || feedbackConfigPending || document.visibilityState === 'hidden') return;
        var requestId = randomHex(16);
        var controller = new AbortController();
        var params = new URLSearchParams({ code: config.code, request_id: requestId });
        if (String(config.code).trim().toLowerCase() === '__radar_auto__') params.set('url', behaviorUrl(window.location.href));
        if (config.platformWorkspaceId) params.set('workspace_id', config.platformWorkspaceId);
        if (config.platformProjectId) params.set('project_id', config.platformProjectId);
        feedbackConfigPending = requestId;
        var timer = window.setTimeout(function () { controller.abort(); }, 8000);
        window.fetch(config.endpoint + '/sdk/feedback-config?' + params.toString(), {
            credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', signal: controller.signal
        }).then(function (response) {
            if (!response.ok) throw new Error('Feedback configuration unavailable.');
            return response.json();
        }).then(function (settings) {
            if (window.Radar !== radarApi || feedbackConfigPending !== requestId || typeof settings.enabled !== 'boolean') return;
            config.feedback = settings.enabled;
            renderFeedbackWidget();
        }).catch(function () {
            // Keep the last confirmed state. The collector still checks every submission.
        }).finally(function () {
            window.clearTimeout(timer);
            if (feedbackConfigPending === requestId) feedbackConfigPending = null;
        });
    }

    function renderFeedbackWidget() {
        if (!config.feedback) {
            if (feedbackHost) feedbackHost.remove();
            feedbackHost = null;
            return;
        }
        if (!document.body) return;
        if (feedbackHost) {
            feedbackHost.dataset.position = config.feedbackPosition;
            return;
        }
        var zh = /^zh\b/i.test(document.documentElement.lang || navigator.language || '');
        var copy = zh ? {
            button: '意见反馈', title: '告诉我们你的想法', hint: '遇到了问题，或有改进建议？欢迎告诉我们。',
            label: '反馈内容', placeholder: '请描述你的问题或建议…', close: '关闭', send: '提交反馈',
            sending: '正在提交…', success: '反馈已收到，谢谢你的建议！',
            failure: '暂时无法确认提交，请稍后重试。你的内容已保留。',
            privacy: '会附带当前页面地址和程序版本，不包含网址参数。请勿填写密码等敏感信息。'
        } : {
            button: 'Feedback', title: 'Share your feedback', hint: 'Found a problem or have an idea? Let us know.',
            label: 'Your feedback', placeholder: 'Describe your problem or suggestion…', close: 'Close', send: 'Send feedback',
            sending: 'Sending…', success: 'Feedback received. Thank you!',
            failure: 'We could not confirm delivery. Please try again later. Your message has been kept.',
            privacy: 'Includes the current page address and app version, without URL parameters. Please do not include passwords or other sensitive details.'
        };
        var host = document.createElement('div');
        host.id = 'radar-feedback';
        host.className = 'rr-block';
        host.dataset.position = config.feedbackPosition;
        var root = host.attachShadow({ mode: 'open' });
        root.innerHTML = '<style>' +
            ':host{all:initial!important;position:fixed!important;right:16px!important;bottom:16px!important;top:auto!important;z-index:2147483646!important;font:14px/1.5 system-ui,sans-serif!important;color:#172033!important;color-scheme:light!important}' +
            ':host([data-position="top-right"]){top:16px!important;bottom:auto!important}' +
            '*{box-sizing:border-box} [hidden]{display:none!important} button,textarea{font:inherit}' +
            'button{cursor:pointer} button:focus-visible,textarea:focus-visible{outline:3px solid #6c9ef8;outline-offset:3px}' +
            '.launch,.send{border:0;border-radius:12px;background:#172033;color:white;padding:11px 18px;font-weight:600}' +
            '.launch{float:right;box-shadow:0 4px 20px #17203326}' +
            '.panel{width:min(360px,calc(100vw - 32px));max-height:calc(100dvh - 32px);overflow:auto;background:white;border:1px solid #e2e5eb;border-radius:18px;box-shadow:0 12px 48px #17203326;padding:22px}' +
            'header{display:flex;align-items:start;justify-content:space-between;gap:12px}h2{font-size:18px;line-height:1.4;margin:0;font-weight:650}' +
            '.close{border:0;background:#f1f3f6;color:#475569;border-radius:8px;padding:2px 9px;font-size:22px;line-height:1.3}' +
            'p{color:#647084;margin:10px 0 18px}label{display:block;font-weight:600;margin-bottom:8px}' +
            'textarea{display:block;width:100%;min-height:130px;max-height:35vh;resize:vertical;border:1px solid #cbd1dc;border-radius:10px;padding:12px;color:#172033;background:white}' +
            '.privacy{font-size:12px;margin:12px 0 18px}.send{width:100%}button:disabled{opacity:.6;cursor:wait}' +
            '.status{margin:12px 0 0;color:#21644d}.status.error{color:#b42318}' +
            '</style><button class="launch" type="button" aria-expanded="false" aria-controls="panel"></button>' +
            '<section class="panel" id="panel" role="dialog" aria-labelledby="title" hidden><header><h2 id="title"></h2><button class="close" type="button">×</button></header>' +
            '<p class="hint"></p><form><label for="message"></label><textarea id="message" class="rr-mask" required maxlength="4000"></textarea>' +
            '<p class="privacy"></p><button class="send" type="submit"></button><p class="status" role="status" aria-live="polite"></p></form></section>';
        var launch = root.querySelector('.launch');
        var panel = root.querySelector('.panel');
        var close = root.querySelector('.close');
        var input = root.querySelector('textarea');
        var send = root.querySelector('.send');
        var status = root.querySelector('.status');
        launch.textContent = copy.button;
        root.querySelector('h2').textContent = copy.title;
        root.querySelector('.hint').textContent = copy.hint;
        root.querySelector('label').textContent = copy.label;
        root.querySelector('.privacy').textContent = copy.privacy;
        close.setAttribute('aria-label', copy.close);
        input.placeholder = copy.placeholder;
        send.textContent = copy.send;
        function toggle(open) {
            panel.hidden = !open;
            launch.hidden = open;
            launch.setAttribute('aria-expanded', String(open));
            (open ? input : launch).focus();
        }
        launch.addEventListener('click', function () { toggle(true); });
        close.addEventListener('click', function () { toggle(false); });
        root.addEventListener('keydown', function (event) {
            if (event.key === 'Escape' && !panel.hidden) { event.stopPropagation(); toggle(false); }
        });
        root.querySelector('form').addEventListener('submit', function (event) {
            event.preventDefault();
            if (send.disabled) return;
            input.setCustomValidity(input.value.trim() ? '' : copy.placeholder);
            if (!input.reportValidity()) return;
            send.disabled = true;
            input.readOnly = true;
            send.textContent = copy.sending;
            status.textContent = '';
            status.className = 'status';
            captureFeedback(input.value).then(function () {
                input.value = '';
                status.textContent = copy.success;
            }).catch(function () {
                status.className = 'status error';
                status.textContent = copy.failure;
            }).finally(function () {
                send.disabled = false;
                input.readOnly = false;
                send.textContent = copy.send;
            });
        });
        input.addEventListener('input', function () { input.setCustomValidity(''); status.textContent = ''; });
        feedbackHost = host;
        document.body.appendChild(host);
    }

    var radarApi = {
        version: SDK_VERSION,
        track: function () { return null; },
        trackConversion: trackConversion,
        page: function (path) { pageview(path); },
        identify: function () { return null; },
        reset: function () { return null; },
        setConsent: function (granted) {
            if (granted === false) {
                config.trackBehavior = false;
                config.trackGeo = false;
                runtimeQueue = runtimeQueue.filter(function (event) {
                    return event.type !== 'pageview' && event.type !== 'click' && event.type !== 'geo_visit' && event.type !== 'conversion';
                });
            } else if (granted === true) {
                config.trackBehavior = true;
                config.trackGeo = geoConfigured;
                installBehaviorCapture();
                queueGeoVisit();
            }
        },
        optOut: function () {
            config.trackBehavior = false;
            config.trackGeo = false;
            runtimeQueue = runtimeQueue.filter(function (event) {
                return event.type !== 'pageview' && event.type !== 'click' && event.type !== 'geo_visit' && event.type !== 'conversion';
            });
        },
        flush: function () { return flushRuntime(); },
        heartbeat: function () {
            trackSpan({span_name: 'lifecycle.heartbeat', duration_ms: 0, span_kind: 'internal', data: {lifecycle: 'heartbeat'}});
            return true;
        },
        ready: Promise.resolve({ status: 'initialized' }),
        getStatus: function () { return { status: telemetryStatus }; },
        setBeforeSend: function (hook) { beforeSend = typeof hook === 'function' ? hook : null; },
        trackSpan: trackSpan,
        captureError: function (payload) {
            payload = payload || {};
            if (payload.message) trackEnhancedError(payload.type || 'manual', payload.message, payload);
        },
        trackError: function (message, source, line, column, stack) {
            trackEnhancedError('javascript', message, { url: source, stack: stack,
                context: { line: line, column: column }, handled: true, severity: 'error' });
        },
        captureException: function (error, context) {
            context = context || {};
            trackEnhancedError('exception', error && error.message || String(error), mergeObjects(context, {
                name: error && error.name || 'Error', stack: error && error.stack || null,
                handled: true, severity: context.severity || 'error'
            }));
        },
        captureMessage: function (message, level, context) {
            trackEnhancedError('message', message, mergeObjects(context || {}, { handled: true, severity: level || 'error' }));
        },
        captureFeedback: captureFeedback,
        setFeedbackEnabled: function (enabled, options) {
            config.feedback = enabled === true;
            if (options && options.position) config.feedbackPosition = options.position === 'top-right' ? 'top-right' : 'bottom-right';
            renderFeedbackWidget();
        },
        setUser: function (user) {
            window._radarUser = user || null;
        },
        setErrorContext: function (context) {
            context = context || {};
            if (context.release !== undefined) config.release = context.release;
            if (context.environment !== undefined) config.environment = context.environment;
            globalErrorContext.tags = mergeObjects(globalErrorContext.tags, context.tags || null);
            globalErrorContext.context = mergeObjects(globalErrorContext.context, context.context || null);
        },
        addBreadcrumb: function (message, category, data) {
            if (!window._radarBreadcrumbs) window._radarBreadcrumbs = [];
            window._radarBreadcrumbs.push({ message: message, category: category || 'custom', data: data || {}, timestamp: Date.now() });
            if (window._radarBreadcrumbs.length > 50) window._radarBreadcrumbs.shift();
        },
        createErrorBoundary: function (React) {
            if (!React || !React.Component) return null;
            function RadarErrorBoundary(props) { React.Component.call(this, props); this.state = { hasError: false, error: null }; }
            RadarErrorBoundary.prototype = Object.create(React.Component.prototype);
            RadarErrorBoundary.prototype.constructor = RadarErrorBoundary;
            RadarErrorBoundary.getDerivedStateFromError = function (error) { return { hasError: true, error: error }; };
            RadarErrorBoundary.prototype.componentDidCatch = function (error, info) {
                window.Radar.captureException(error, { context: { component_stack: info && info.componentStack } });
            };
            RadarErrorBoundary.prototype.render = function () { return this.state.hasError ? (this.props.fallback || null) : this.props.children; };
            return RadarErrorBoundary;
        },
        getConfig: function () {
            return { enabled: config.enabled, region: config.region, endpoint: config.endpoint, behaviorEnabled: config.trackBehavior, geoEnabled: config.trackGeo,
                release: config.release, environment: config.environment,
                feedbackEnabled: config.feedback, feedbackPosition: config.feedbackPosition };
        },
        getSession: function () {
            // Opaque correlation IDs, not credentials. A backend conversion
            // endpoint resolves the privacy-preserving visitor on the server.
            return config.trackGeo ? { session_id: sessionId, tracking_code: config.code } : null;
        }
    };

    window.Radar = radarApi;

    installErrorCapture();
    installPerformanceCapture();
    installBehaviorCapture();
    queueGeoVisit();
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', renderFeedbackWidget, { once: true });
    else renderFeedbackWidget();
    // Let the application finish its initial render before loading this optional UI.
    window.setTimeout(refreshFeedbackConfig, 1000);
    window.setInterval(refreshFeedbackConfig, 60000);
    window.addEventListener('focus', refreshFeedbackConfig);
    document.addEventListener('visibilitychange', function () {
        if (document.visibilityState === 'visible') refreshFeedbackConfig();
    });
    window.setInterval(flushRuntime, config.flushInterval);
    if (config.heartbeatIntervalMs) window.setInterval(function () {
        radarApi.heartbeat();
        flushRuntime();
    }, config.heartbeatIntervalMs);
    window.addEventListener('pagehide', function () { flushRuntime({ keepalive: true }); });
}());
