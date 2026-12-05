const CACHE   = 'sanjineer-v3'; // bumped again: status-bar-style switched from black-translucent to black
const OFFLINE_QUEUE_KEY = 'sanj_offline_queue';

// ── Install: cache the app shell (the page itself) ───────────────────────────
self.addEventListener('install', function(e) {
  e.waitUntil(
    caches.open(CACHE).then(function(c) {
      // Cache the app's own URL
      return c.addAll([self.location.origin + '/']);
    }).catch(function(){})
  );
  self.skipWaiting();
});

// ── Activate: prune old caches ────────────────────────────────────────────────
self.addEventListener('activate', function(e) {
  e.waitUntil(
    caches.keys().then(function(keys) {
      return Promise.all(keys.filter(function(k){ return k !== CACHE; }).map(function(k){ return caches.delete(k); }));
    })
  );
  self.clients.claim();
});

// ── Fetch: cache-first for navigation, network-first for Supabase API ────────
self.addEventListener('fetch', function(e) {
  var url = e.request.url;

  // For Supabase API calls — network first, queue if offline
  if (url.includes('supabase.co')) {
    // ROOT-CAUSE FIX (offline queue): this used to intercept and queue
    // EVERY non-GET request to any supabase.co URL — that included RPC
    // calls (/rest/v1/rpc/*: create_project, redeem_join_code,
    // assign_member_to_project, mark_po_received, ...) and Auth requests
    // (/auth/v1/*: login, OTP verify). Both got a fake HTTP 202
    // {offline_queued:true} handed back as if the call had succeeded,
    // and both got blindly replayed later as a raw HTTP request with no
    // idempotency awareness — no distinction between a safe-to-resend
    // upsert and a one-shot side-effecting call. That's exactly the
    // mechanism that could recreate the duplicate-project bug (create
    // project offline -> fake success -> user retries when back online
    // -> the queued replay of the FIRST attempt also fires -> two
    // creates), and for Auth it's worse: a queued OTP verify replays a
    // token that's already expired by the time connectivity returns,
    // and the fake 202 in the meantime doesn't remotely match the real
    // {session,user} shape callers expect, which is a crash risk.
    // Only genuinely idempotent REST table writes (upserts with
    // on_conflict, which collapse safely no matter how many times they
    // land) are safe to queue-and-replay this way. RPCs and Auth must
    // fail honestly offline so the caller's own error handling runs —
    // not be silently masked as success.
    var isRpcOrAuth = (url.indexOf('/rest/v1/rpc/') !== -1) || (url.indexOf('/auth/v1/') !== -1);
    if (e.request.method !== 'GET' && !isRpcOrAuth) {
      // Mutation — try network; if offline, clone & queue
      e.respondWith(
        fetch(e.request.clone()).catch(function() {
          // Offline: queue the mutation for later replay
          return e.request.clone().text().then(function(body) {
            var entry = {
              url: url,
              method: e.request.method,
              headers: {},
              body: body,
              ts: Date.now()
            };
            // Store via postMessage to the client since IDB isn't in scope here
            self.clients.matchAll().then(function(clients) {
              clients.forEach(function(c) {
                c.postMessage({ type: 'QUEUE_OFFLINE_MUTATION', entry: entry });
              });
            });
            return new Response(JSON.stringify({ offline_queued: true }), {
              status: 202, headers: { 'Content-Type': 'application/json' }
            });
          });
        })
      );
      return;
    }
    if (e.request.method !== 'GET' && isRpcOrAuth) {
      // RPC or Auth mutation — let it fail honestly offline. No queue,
      // no fake success. The app's own .catch()/error handlers (already
      // present at every _sb.rpc()/auth call site) are what should run.
      e.respondWith(fetch(e.request));
      return;
    }
    // GET to Supabase — network first, no cache
    e.respondWith(fetch(e.request).catch(function() {
      return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));
    return;
  }

  // For navigation requests — cache first (serve app shell offline)
  if (e.request.mode === 'navigate') {
    e.respondWith(
      fetch(e.request).then(function(resp) {
        if (resp && resp.status === 200) {
          var clone = resp.clone();
          caches.open(CACHE).then(function(c) { c.put(e.request, clone); });
        }
        return resp;
      }).catch(function() {
        return caches.match(e.request).then(function(cached) {
          return cached || caches.match('/') || new Response('<h2>Offline — Please connect to internet once to load the app.</h2>', { headers: { 'Content-Type': 'text/html' } });
        });
      })
    );
    return;
  }

  // For CDN scripts (xlsx, razorpay etc) — cache first
  if (url.includes('cdnjs.cloudflare.com') || url.includes('checkout.razorpay.com') || url.includes('googleapis.com') || url.includes('jsdelivr.net')) {
    e.respondWith(
      caches.match(e.request).then(function(cached) {
        if (cached) return cached;
        return fetch(e.request).then(function(resp) {
          if (resp && resp.status === 200) {
            var clone = resp.clone();
            caches.open(CACHE).then(function(c) { c.put(e.request, clone); });
          }
          return resp;
        }).catch(function() { return new Response('', { status: 408 }); });
      })
    );
    return;
  }

  // Default: try network then cache
  e.respondWith(
    fetch(e.request).catch(function() { return caches.match(e.request); })
  );
});

// ── Web Push (added): show server-sent notifications, focus/open the app on tap ──
self.addEventListener('push', function(e) {
  var d = {};
  try { d = e.data ? e.data.json() : {}; } catch (x) { d = { title: 'Sanjineer', body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Sanjineer', {
    body: d.body || '',
    tag: d.tag || undefined,
    renotify: !!d.tag,
    vibrate: [200, 100, 200],
    data: { url: d.url || '/', type: d.type || '', project_id: d.project_id || '' }
  }));
});
self.addEventListener('notificationclick', function(e) {
  e.notification.close();
  var data = e.notification.data || {};
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function(list) {
    for (var i = 0; i < list.length; i++) {
      if ('focus' in list[i]) { list[i].postMessage({ type: 'PUSH_CLICK', data: data }); return list[i].focus(); }
    }
    return self.clients.openWindow(data.url || '/');
  }));
});
