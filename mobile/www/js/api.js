// Tiny API client for the read-only mobile API.
// - Adds the bearer token.
// - Times out hung requests so the UI never waits forever.
// - Keeps a localStorage snapshot of every successful GET so the app can show
//   the last known numbers when the shop PC or Tailscale is unreachable.
(function () {
  'use strict';

  const CACHE_PREFIX = 'casher_mobile_cache:';

  class ApiError extends Error {
    constructor(status, message, data) {
      super(message || 'خطأ غير متوقع');
      this.name = 'ApiError';
      this.status = status;
      this.data = data || null;
    }
  }

  class NetworkError extends Error {
    constructor(message) {
      super(message || 'تعذر الاتصال بالسيرفر');
      this.name = 'NetworkError';
    }
  }

  const client = {
    serverUrl: '',
    token: '',
    ApiError,
    NetworkError,
    onUnauthorized: null,

    normalizeServerUrl(raw) {
      let s = String(raw || '').trim();
      if (!s) return '';
      // Reject explicit non-HTTP schemes instead of mangling them.
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
        if (!/^https?:\/\//i.test(s)) return '';
      } else {
        s = 'https://' + s;
      }
      s = s.replace(/\/+$/, '').replace(/\/api$/i, '');
      try {
        const u = new URL(s);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
        const host = u.hostname || '';
        // Hostnames: Tailscale names, IPs, localhost. Reject spaces / percent-encoding
        // that the URL parser may silently accept (e.g. "not a url" -> not%20a%20url).
        if (!host || /\s|%/.test(host)) return '';
        if (!/^[a-z0-9.-]+$/i.test(host) && !/^\[[0-9a-f:]+\]$/i.test(host)) return '';
        if (/^[.-]|[.]$|\.\./.test(host)) return '';
        const path = u.pathname.replace(/\/+$/, '');
        return u.origin + (path === '/' ? '' : path);
      } catch (e) {
        return '';
      }
    },

    cacheKey(path) {
      return CACHE_PREFIX + path;
    },

    getCache(path) {
      try {
        const raw = localStorage.getItem(CACHE_PREFIX + path);
        if (!raw) return null;
        const entry = JSON.parse(raw);
        if (!entry || entry.data === undefined) return null;
        return { data: entry.data, at: Number(entry.at) || 0 };
      } catch (e) {
        return null;
      }
    },

    setCache(path, data) {
      try {
        localStorage.setItem(CACHE_PREFIX + path, JSON.stringify({ at: Date.now(), data }));
      } catch (e) {
        // Storage full / private mode: caching is best-effort only.
      }
    },

    clearCache() {
      try {
        const keys = [];
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && k.startsWith(CACHE_PREFIX)) keys.push(k);
        }
        keys.forEach(k => localStorage.removeItem(k));
      } catch (e) {}
    },

    cacheStats() {
      let count = 0;
      let chars = 0;
      try {
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && k.startsWith(CACHE_PREFIX)) {
            count++;
            chars += k.length + (localStorage.getItem(k) || '').length;
          }
        }
      } catch (e) {}
      return { count, kb: Math.max(1, Math.round((chars * 2) / 1024)) };
    },

    async request(method, path, opts) {
      opts = opts || {};
      if (!this.serverUrl) throw new NetworkError('مفيش عنوان سيرفر');
      const url = this.serverUrl.replace(/\/+$/, '') + path;
      const headers = {};
      if (this.token) headers['Authorization'] = 'Bearer ' + this.token;
      let body;
      if (opts.body !== undefined) {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify(opts.body);
      }

      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), opts.timeout || 12000);
      let res;
      try {
        res = await fetch(url, { method, headers, body, signal: ctrl.signal });
      } catch (e) {
        clearTimeout(timer);
        throw new NetworkError('تعذر الاتصال بالسيرفر');
      }
      clearTimeout(timer);

      const text = await res.text();
      let json = null;
      if (text) {
        try { json = JSON.parse(text); } catch (e) { json = null; }
      }

      if (!res.ok) {
        const msg = (json && (json.message || json.error)) || ('خطأ في السيرفر (' + res.status + ')');
        if (res.status === 401 && !opts.noUnauthorized) {
          if (typeof this.onUnauthorized === 'function') {
            try { this.onUnauthorized(); } catch (e) {}
          }
        }
        throw new ApiError(res.status, msg, json);
      }

      if (method === 'GET' && opts.cache !== false) this.setCache(path, json);
      return json;
    },

    get(path, opts) {
      return this.request('GET', path, opts);
    },

    // GET with offline fallback: on a network failure return the last cached
    // copy of the same path (marked stale). Server/auth errors still throw.
    async getCached(path, opts) {
      try {
        const data = await this.request('GET', path, opts);
        return { data, stale: false, cachedAt: Date.now() };
      } catch (e) {
        if (e instanceof NetworkError) {
          const c = this.getCache(path);
          if (c) return { data: c.data, stale: true, cachedAt: c.at };
        }
        throw e;
      }
    },
  };

  window.API = client;
})();
