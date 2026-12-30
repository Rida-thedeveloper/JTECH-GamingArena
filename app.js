(() => {
  const games = (window.JTECH_GAMES || []).filter(Boolean);
  const categories = [...new Set(games.map(g => g.category).filter(Boolean))];
  const $ = s => document.querySelector(s);
  const $$ = s => [...document.querySelectorAll(s)];

  let activeFilter = 'All games';
  let lastBrowseHash = '#discover';
  let slideIndex = 0;
  let slideTimer;
  let toastTimer;
  let loadedLoaderUrl = '';
  let activeUnityInstance = null;
  let playSessionId = 0;
  const trackedAudioContexts = new Set();

  const wrapAudioContext = key => {
    const NativeCtx = window[key];
    if (!NativeCtx || NativeCtx.__jtechWrapped) return;
    const WrappedCtx = function (...args) {
      const ctx = new NativeCtx(...args);
      trackedAudioContexts.add(ctx);
      return ctx;
    };
    WrappedCtx.prototype = NativeCtx.prototype;
    WrappedCtx.__jtechWrapped = true;
    window[key] = WrappedCtx;
  };
  wrapAudioContext('AudioContext');
  wrapAudioContext('webkitAudioContext');

  const stopAllGameAudio = () => {
    for (const ctx of trackedAudioContexts) {
      try {
        if (ctx.state !== 'closed') {
          ctx.suspend?.().catch(() => {});
          ctx.close?.().catch(() => {});
        }
      } catch {
        // Ignore
      }
      trackedAudioContexts.delete(ctx);
    }
    document.querySelectorAll('audio, video').forEach(el => {
      try {
        el.pause();
      } catch {
        // Ignore
      }
    });
  };

  const teardownUnity = async () => {
    playSessionId++;
    const inst = activeUnityInstance;
    activeUnityInstance = null;
    if (inst && typeof inst.Quit === 'function') {
      try {
        await inst.Quit();
      } catch {
        // Ignore quit errors
      }
    }
    stopAllGameAudio();
    const playView = $('#view-play');
    if (playView) playView.innerHTML = '';
  };

  const saved = new Set(JSON.parse(localStorage.getItem('jtech-library') || '[]'));
  const gameById = id => games.find(g => g.id === id);
  const hasBuild = g => !!(g.webgl && g.webgl.loaderUrl && g.webgl.dataUrl && g.webgl.frameworkUrl && g.webgl.codeUrl);
  const resolveGameAsset = (w, url) => {
    const base = window.JTECH_ASSET_BASE ? window.JTECH_ASSET_BASE : (w.baseUrl || '');
    return (/^https?:\/\//i.test(url) || url.startsWith('/')) ? url : base + url;
  };

  const inflightDataBlobs = new Map();
  const inflightRuntimeWarm = new Set();
  const progressListeners = new Map();
  const preloadControllers = new Map();

  const registerServiceWorker = () => {
    if ('serviceWorker' in navigator && /^https?:$/i.test(location.protocol)) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
  };

  const openAssetDb = () => new Promise((resolveDb, rejectDb) => {
    if (!window.indexedDB) {
      rejectDb(new Error('No IndexedDB'));
      return;
    }
    const req = indexedDB.open('jtech-webgl-cache', 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains('blobs')) {
        req.result.createObjectStore('blobs');
      }
    };
    req.onsuccess = () => resolveDb(req.result);
    req.onerror = () => rejectDb(req.error);
  });

  const getCachedBlob = async key => {
    try {
      const db = await openAssetDb();
      return await new Promise((res, rej) => {
        const tx = db.transaction('blobs', 'readonly');
        const req = tx.objectStore('blobs').get(key);
        req.onsuccess = () => res(req.result || null);
        req.onerror = () => rej(req.error);
      });
    } catch {
      return null;
    }
  };

  const setCachedBlob = async (key, blob) => {
    try {
      const db = await openAssetDb();
      await new Promise((res, rej) => {
        const tx = db.transaction('blobs', 'readwrite');
        const req = tx.objectStore('blobs').put(blob, key);
        req.onsuccess = () => res();
        req.onerror = () => rej(req.error);
      });
    } catch {
      // Ignore quota errors
    }
  };

  const abortOtherPreloads = activeGameId => {
    for (const [id, ctrl] of preloadControllers.entries()) {
      if (id !== activeGameId) {
        ctrl.abort();
        preloadControllers.delete(id);
      }
    }
  };

  const warmRuntimeFiles = (g, signal) => {
    if (!hasBuild(g)) return Promise.resolve();
    const w = g.webgl;
    const key = g.id;
    if (inflightRuntimeWarm.has(key)) return Promise.resolve();
    inflightRuntimeWarm.add(key);

    const urls = [w.loaderUrl, w.frameworkUrl, w.codeUrl];
    if (!Array.isArray(w.dataParts) && w.dataUrl) urls.push(w.dataUrl);

    return Promise.all(
      urls.map(u => fetch(resolveGameAsset(w, u), { signal }).catch(() => {}))
    ).finally(() => {
      if (signal?.aborted) inflightRuntimeWarm.delete(key);
    });
  };

  const getOrDownloadDataBlob = (g, onProgress, signal) => {
    const w = g.webgl;
    const cacheKey = `${g.id}@${w.productVersion || '0.1.0'}`;
    if (onProgress) progressListeners.set(cacheKey, onProgress);

    if (inflightDataBlobs.has(cacheKey)) {
      return inflightDataBlobs.get(cacheKey);
    }

    const job = (async () => {
      const cached = await getCachedBlob(cacheKey);
      if (cached instanceof Blob && cached.size > 0) {
        progressListeners.get(cacheKey)?.(75, Math.round(cached.size / 1048576), Math.round(cached.size / 1048576), true);
        return cached;
      }

      const parts = w.dataParts;
      const loadedPerPart = new Array(parts.length).fill(0);
      const expectedTotal = w.dataSize || 1;
      const totalMB = Math.round(expectedTotal / 1048576);

      const buffers = await Promise.all(parts.map(async (partUrl, idx) => {
        const res = await fetch(resolveGameAsset(w, partUrl), { signal });
        if (!res.ok) throw new Error(`Failed to fetch ${partUrl} (${res.status})`);
        if (!res.body || !res.body.getReader) {
          const ab = await res.arrayBuffer();
          loadedPerPart[idx] = ab.byteLength;
          return ab;
        }
        const reader = res.body.getReader();
        const chunks = [];
        let received = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          received += value.byteLength;
          loadedPerPart[idx] = received;
          const sum = loadedPerPart.reduce((a, b) => a + b, 0);
          const pct = Math.min(85, Math.round((sum / expectedTotal) * 85));
          const mb = Math.round(sum / 1048576);
          progressListeners.get(cacheKey)?.(pct, mb, totalMB, false);
        }
        const merged = new Uint8Array(received);
        let offset = 0;
        for (const c of chunks) {
          merged.set(c, offset);
          offset += c.byteLength;
        }
        return merged.buffer;
      }));

      const blob = new Blob(buffers, { type: 'application/octet-stream' });
      await setCachedBlob(cacheKey, blob);
      return blob;
    })();

    inflightDataBlobs.set(cacheKey, job);
    job.finally(() => inflightDataBlobs.delete(cacheKey));
    return job;
  };

  const preloadSingleGame = async g => {
    if (!hasBuild(g)) return;
    if (preloadControllers.has(g.id)) return;
    const ctrl = new AbortController();
    preloadControllers.set(g.id, ctrl);
    try {
      await warmRuntimeFiles(g, ctrl.signal);
      if (Array.isArray(g.webgl.dataParts) && g.webgl.dataParts.length && !ctrl.signal.aborted) {
        await getOrDownloadDataBlob(g, null, ctrl.signal);
      }
    } catch {
      // Aborted or best-effort preload; Play view handles errors visibly
    } finally {
      preloadControllers.delete(g.id);
    }
  };

  const prioritizeGamePreload = id => {
    const g = gameById(id);
    if (!hasBuild(g)) return;
    const conn = navigator.connection;
    if (conn && (conn.saveData || conn.effectiveType === '2g' || conn.effectiveType === 'slow-2g')) return;
    abortOtherPreloads(g.id);
    preloadSingleGame(g);
  };

  const preloadPlayableGames = () => {
    const conn = navigator.connection;
    if (conn && (conn.saveData || conn.effectiveType === '2g' || conn.effectiveType === 'slow-2g')) return;
    const playable = games
      .filter(hasBuild)
      .sort((a, b) => (a.webgl.dataSize || 20000000) - (b.webgl.dataSize || 20000000));
    if (!playable.length) return;

    const run = async () => {
      for (const g of playable) {
        if (location.hash.startsWith('#play/')) return;
        await preloadSingleGame(g);
      }
    };

    const schedule = () => {
      if ('requestIdleCallback' in window) {
        requestIdleCallback(() => setTimeout(run, 400), { timeout: 1500 });
      } else {
        setTimeout(run, 600);
      }
    };

    if (document.readyState === 'complete') schedule();
    else window.addEventListener('load', schedule, { once: true });
  };
  const escapeHtml = s => String(s || '').replace(/[&<>"']/g, c => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[c]));
  const img = (url, alt = '') => `<img src="${url}" alt="${escapeHtml(alt)}" loading="lazy" />`;

  function syncLibrary() {
    localStorage.setItem('jtech-library', JSON.stringify([...saved]));
    const countEl = $('#libraryCount');
    if (countEl) countEl.textContent = saved.size;
    const mobileCount = $('#mobileLibraryCount');
    if (mobileCount) mobileCount.textContent = saved.size;
  }

  function toast(message) {
    const el = $('#toast');
    el.textContent = message;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2400);
  }

  function card(g, index = 0) {
    const playable = hasBuild(g);
    const isSaved = saved.has(g.id);
    const badges = [
      playable ? '<span class="game-badge playable">Playable</span>' : '',
      g.isNew ? '<span class="game-badge">New</span>' : ''
    ].filter(Boolean).join('');

    return `
      <article class="game-card" style="--card-index:${index}">
        <button class="card-art" data-detail="${g.id}" aria-label="View ${escapeHtml(g.title)}">
          ${img(g.thumb, g.title)}
          ${badges ? `<div class="card-badges">${badges}</div>` : ''}
        </button>
        <div class="card-info">
          <div>
            <button class="card-title" data-detail="${g.id}">${escapeHtml(g.title)}</button>
            <small>${escapeHtml(g.genre)}</small>
          </div>
          <button
            class="save-button ${isSaved ? 'saved' : ''}"
            data-save="${g.id}"
            aria-label="${isSaved ? 'Remove' : 'Save'} ${escapeHtml(g.title)} ${isSaved ? 'from' : 'to'} library"
          >${isSaved ? '♥' : '♡'}</button>
        </div>
      </article>
    `;
  }

  function renderRail(id, list) {
    $(id).innerHTML = list.map((g, i) => card(g, i)).join('');
  }

  function renderCategories(target) {
    $(target).innerHTML = categories.map((c, i) => {
      const count = games.filter(g => g.category === c).length;
      return `
        <button class="category-tile cat-${i % 4}" data-category="${escapeHtml(c)}">
          <div class="category-meta">
            <span class="category-name">${escapeHtml(c)}</span>
            <span class="category-count">${count} ${count === 1 ? 'title' : 'titles'}</span>
          </div>
          <span class="category-arrow" aria-hidden="true">↗</span>
        </button>
      `;
    }).join('');
  }

  function getHeroPicks() {
    const excluded = new Set(['delivery-game', 'nova-7', 'deep-signal', 'the-last-exit']);
    const customThumb = g => typeof g.cover === 'string' && g.cover.startsWith('./assets/');
    const picks = games.filter(g => g.featured && !excluded.has(g.id) && customThumb(g));
    return picks.length ? picks : games.filter(g => g.featured && !excluded.has(g.id));
  }

  function renderHero() {
    const picks = getHeroPicks();
    if (!picks.length) return;
    slideIndex = (slideIndex + picks.length) % picks.length;
    const g = picks[slideIndex];
    const playable = hasBuild(g);

    $('#heroImage').style.backgroundImage = `url("${g.cover}")`;
    $('#heroCounter').textContent = `${String(slideIndex + 1).padStart(2, '0')} / ${String(picks.length).padStart(2, '0')}`;

    $('#heroContent').innerHTML = `
      <div class="hero-meta">
        <span class="hero-genre">${escapeHtml(g.genre)}</span>
        <span class="status-pill ${playable ? '' : 'pending'}">
          ${playable ? 'Playable in browser' : 'Preview available'}
        </span>
      </div>
      <h1>${escapeHtml(g.title)}</h1>
      <p>${escapeHtml(g.description)}</p>
      <div class="hero-actions">
        <button class="primary-button" data-play="${g.id}" ${playable ? '' : 'disabled title="This game is not playable yet"'}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg> ${playable ? 'Play now' : 'Coming soon'}
        </button>
        <button class="secondary-button" data-detail="${g.id}">Explore game</button>
        ${g.videoUrl ? `<button class="trailer-button" data-trailer="${g.id}"><span>▷</span> Watch trailer</button>` : ''}
      </div>
    `;

    $('#heroDots').innerHTML = picks.map((item, i) => `
      <button
        type="button"
        class="hero-dot-btn ${i === slideIndex ? 'current' : ''}"
        data-slide="${i}"
        aria-label="Show ${escapeHtml(item.title)}"
        aria-pressed="${i === slideIndex ? 'true' : 'false'}"
      ></button>
    `).join('');
  }

  function resetAutoplay() {
    clearInterval(slideTimer);
    slideTimer = setInterval(() => {
      slideIndex++;
      renderHero();
    }, 7000);
  }

  function renderAll(filter = 'All games', query = '') {
    activeFilter = filter;
    $$('[data-filter]').forEach(b => b.classList.toggle('active', b.dataset.filter === filter));
    const q = query.trim().toLowerCase();
    const list = games.filter(g =>
      (filter === 'All games' || g.category === filter) &&
      (!q || `${g.title} ${g.genre} ${g.category} ${g.description}`.toLowerCase().includes(q))
    );

    const countText = `${list.length} ${list.length === 1 ? 'game' : 'games'}`;
    const countEl = $('#resultsCount');
    if (countEl) countEl.textContent = countText;
    const discoverCountEl = $('#discoverResultsCount');
    if (discoverCountEl) discoverCountEl.textContent = countText;

    const html = list.length
      ? list.map((g, i) => card(g, i)).join('')
      : `
        <div class="empty-state">
          <h3>No matching titles</h3>
          <p>Try clearing your search or switching to another genre.</p>
          <button class="secondary-button" data-clear-search>Clear filters</button>
        </div>
      `;

    const allGrid = $('#allGameGrid');
    if (allGrid) allGrid.innerHTML = html;
    const discoverGrid = $('#discoverAllGameGrid');
    if (discoverGrid) discoverGrid.innerHTML = html;
  }

  function setDrawerOpen(open) {
    $('#mobileDrawer').classList.toggle('open', open);
    $('#mobileDrawer').setAttribute('aria-hidden', open ? 'false' : 'true');
    $('#mobileScrim').classList.toggle('show', open);
    $('#menuToggle').setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  function showPage(name) {
    if (name !== 'play') {
      teardownUnity();
    }
    if (name !== 'detail') {
      document.querySelectorAll('#view-detail video').forEach(v => {
        try { v.pause(); } catch {}
      });
    }
    $$('.page-view').forEach(v => v.classList.add('hidden'));
    const el = $(`#view-${name}`);
    if (el) el.classList.remove('hidden');
    $$('.nav-link').forEach(n => n.classList.toggle('active', n.dataset.nav === name));
    window.scrollTo(0, 0);
    setDrawerOpen(false);
  }

  function route() {
    const parts = location.hash.replace(/^#/, '').split('/');
    const page = parts[0] || 'discover';

    if (parts[0] === 'game' && parts[1]) {
      showDetail(parts[1]);
      return;
    }
    if (parts[0] === 'play' && parts[1]) {
      showPlay(parts[1]);
      return;
    }
    const browsePage = ['discover', 'all-games', 'categories', 'about', 'library', 'recently-added'].includes(page)
      ? page
      : 'discover';
    lastBrowseHash = `#${browsePage}`;
    if (page === 'all-games') {
      renderAll(activeFilter, $('#searchInput').value);
      showPage(page);
      return;
    }
    if (page === 'library') {
      const list = games.filter(g => saved.has(g.id));
      $('#libraryGrid').innerHTML = list.length
        ? list.map((g, i) => card(g, i)).join('')
        : `
          <div class="empty-state">
            <h3>Your library is empty</h3>
            <p>Save any game from the arena to keep it ready for quick access.</p>
            <a class="primary-button" href="#all-games">Browse catalog</a>
          </div>
        `;
      showPage(page);
      return;
    }
    if (page === 'recently-added') {
      const list = games.filter(g => g.isNew);
      $('#recentGrid').innerHTML = list.map((g, i) => card(g, i)).join('');
      showPage(page);
      return;
    }

    showPage(['discover', 'categories', 'about'].includes(page) ? page : 'discover');
  }

  function renderControlRow(raw) {
    const parts = String(raw).split(/\s*[—-]\s*/);
    if (parts.length >= 2) {
      return `
        <div class="control-row">
          <span class="control-key">${escapeHtml(parts[0])}</span>
          <span class="control-action">${escapeHtml(parts.slice(1).join(' — '))}</span>
        </div>
      `;
    }
    return `<div class="control-row"><span class="control-action">${escapeHtml(raw)}</span></div>`;
  }

  function showDetail(id) {
    const g = gameById(id);
    if (!g) {
      location.hash = '#discover';
      return;
    }
    showPage('detail');
    prioritizeGamePreload(g.id);
    const playable = hasBuild(g);
    const isSaved = saved.has(g.id);
    const view = $('#view-detail');

    view.innerHTML = `
      <div class="detail-hero" style="--detail-image:url('${g.cover}')">
        <div class="wrap">
          <button class="back-link" type="button" data-back-browse>← Back</button>
          <div class="detail-hero-copy">
            <div class="hero-meta">
              <span class="hero-genre">${escapeHtml(g.genre)}</span>
              <span class="status-pill ${playable ? '' : 'pending'}">
                ${playable ? 'Playable in browser' : 'Build coming soon'}
              </span>
            </div>
            <h1>${escapeHtml(g.title)}</h1>
            <div class="hero-actions">
              <button class="primary-button" data-play="${g.id}" ${playable ? '' : 'disabled'}>
                <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg> ${playable ? 'Play now' : 'Build coming soon'}
              </button>
              <button class="secondary-button" data-save="${g.id}">
                ${isSaved ? '♥ Saved in library' : '♡ Save to library'}
              </button>
            </div>
          </div>
        </div>
      </div>

      <div class="wrap detail-body">
        <section class="detail-main">
          <div class="detail-heading">
            <h2>About ${escapeHtml(g.title)}</h2>
            <p>${escapeHtml(g.description)} ${playable ? 'Launch directly in your browser using the JTECH instant player.' : 'Key art and controls are ready; gameplay will unlock soon.'}</p>
          </div>

          <div class="preview-block">
            <h3>Gameplay preview</h3>
            ${g.videoUrl
              ? `<video controls playsinline preload="metadata" poster="${g.cover}"><source src="${g.videoUrl}" type="video/mp4">Your browser does not support MP4 playback.</video>`
              : `<div class="video-placeholder" style="background-image:linear-gradient(90deg,rgba(8,9,12,0.82),rgba(8,9,12,0.22)),url('${g.cover}')"><button disabled aria-label="Preview video unavailable">▷</button><span>Gameplay video coming soon</span></div>`
            }
          </div>

          ${g.screenshots && g.screenshots.length
            ? `<div class="screenshots">${g.screenshots.map(s => img(s, `${g.title} screenshot`)).join('')}</div>`
            : ''}
        </section>

        <aside class="detail-aside">
          <div class="info-panel">
            <span class="panel-title">Specifications</span>
            <div class="info-row"><span>Genre</span><b>${escapeHtml(g.genre)}</b></div>
            <div class="info-row"><span>Category</span><b>${escapeHtml(g.category)}</b></div>
            <div class="info-row"><span>Platform</span><b>Browser</b></div>
            <div class="info-row"><span>Status</span><b class="${playable ? 'available' : 'pending'}">${playable ? 'Playable now' : 'Coming soon'}</b></div>
            ${g.team ? `<div class="info-row info-row-stack"><span>Created by</span><b>${escapeHtml(g.team)}</b></div>` : ''}
          </div>

          <div class="info-panel">
            <span class="panel-title">Controls</span>
            ${(g.controls || ['Controls will be listed here.']).map(renderControlRow).join('')}
          </div>
        </aside>
      </div>
    `;
  }

  async function showPlay(id) {
    const g = gameById(id);
    if (!g) {
      location.hash = '#discover';
      return;
    }
    await teardownUnity();
    const mySession = playSessionId;
    showPage('play');
    const view = $('#view-play');

    if (!hasBuild(g)) {
      view.innerHTML = `
        <div class="play-unavailable">
          <a class="back-link" href="#game/${g.id}">← Back to ${escapeHtml(g.title)}</a>
          <h1>${escapeHtml(g.title)}</h1>
          <p>This title is not playable in the browser yet. Add the game files in <code>games.js</code> when ready.</p>
          <a class="primary-button" href="#game/${g.id}">View game details</a>
        </div>
      `;
      return;
    }

    const w = g.webgl;
    view.innerHTML = `
      <div class="player-top">
        <a href="#game/${g.id}" class="back-link">← Game details</a>
        <strong>${escapeHtml(g.title)}</strong>
        <button class="fullscreen-button" id="fullscreenBtn" type="button">Fullscreen</button>
      </div>
      <div class="unity-stage" id="unityStage">
        <canvas id="unityCanvas" tabindex="0"></canvas>
        <div class="unity-loading" id="unityLoading">
          <h2>${escapeHtml(g.title)}</h2>
          <div class="progress-track"><i id="unityProgress"></i></div>
          <span id="unityStatus">Preparing game...</span>
        </div>
      </div>
      <div class="player-footer">
        <span>JTECH Gaming Arena</span>
        <span>Click inside the stage to capture controls</span>
      </div>
    `;

    const resolve = url => resolveGameAsset(w, url);
    abortOtherPreloads(g.id);

    $('#fullscreenBtn').onclick = () => {
      const stage = $('#unityStage');
      if (!document.fullscreenElement) stage.requestFullscreen?.();
      else document.exitFullscreen?.();
    };

    const ensureLoaderScript = () => new Promise((res, rej) => {
      const loaderSrc = resolve(w.loaderUrl);
      if (window.createUnityInstance && loadedLoaderUrl === loaderSrc) {
        res();
        return;
      }
      const script = document.createElement('script');
      script.src = loaderSrc;
      script.onload = () => {
        loadedLoaderUrl = loaderSrc;
        res();
      };
      script.onerror = () => rej(new Error('LOADER_NOT_FOUND'));
      document.body.appendChild(script);
    });

    const launchUnity = async (retried = false) => {
      let blobUrl = null;
      const cacheKey = `${g.id}@${w.productVersion || '0.1.0'}`;
      try {
        const status = $('#unityStatus');
        const bar = $('#unityProgress');

        // Download loader, framework, wasm, and data chunks concurrently
        const dataPromise = Array.isArray(w.dataParts) && w.dataParts.length
          ? getOrDownloadDataBlob(g, (pct, mb, totalMB, fromCache) => {
              if (bar) bar.style.width = `${pct}%`;
              if (status) {
                status.textContent = fromCache
                  ? 'Loaded from local cache, starting game...'
                  : `Downloading game assets (${mb} / ${totalMB} MB)...`;
              }
            })
          : Promise.resolve(null);

        const [blob] = await Promise.all([
          dataPromise,
          ensureLoaderScript(),
          warmRuntimeFiles(g)
        ]);

        const resolvedDataUrl = blob ? (blobUrl = URL.createObjectURL(blob)) : resolve(w.dataUrl);

        progressListeners.delete(cacheKey);

        const cfg = {
          arguments: [],
          dataUrl: resolvedDataUrl,
          frameworkUrl: resolve(w.frameworkUrl),
          codeUrl: resolve(w.codeUrl),
          streamingAssetsUrl: resolve(w.streamingAssetsUrl || 'StreamingAssets'),
          companyName: w.companyName || 'DefaultCompany',
          productName: w.productName || g.title,
          productVersion: w.productVersion || '0.1.0',
          devicePixelRatio: Math.min(window.devicePixelRatio || 1, 1.5)
        };

        const instance = await window.createUnityInstance($('#unityCanvas'), cfg, p => {
          if (mySession !== playSessionId) return;
          const basePct = blobUrl ? 85 : 0;
          const span = blobUrl ? 15 : 100;
          const pct = Math.round(basePct + p * span);
          if (bar) bar.style.width = `${pct}%`;
          if (status) {
            status.textContent = p < 0.9
              ? (blobUrl ? `Preparing game (${pct}%)...` : `Downloading game assets (${pct}%)...`)
              : 'Starting game & initializing...';
          }
        });

        if (blobUrl) URL.revokeObjectURL(blobUrl);
        if (mySession !== playSessionId) {
          instance?.Quit?.().catch(() => {});
          stopAllGameAudio();
          return;
        }
        activeUnityInstance = instance;
        $('#unityLoading')?.classList.add('gone');
      } catch (err) {
        if (blobUrl) URL.revokeObjectURL(blobUrl);
        const msg = String(err || '');
        if (msg.includes('LOADER_NOT_FOUND')) {
          const l = $('#unityLoading');
          if (!l) return;
          l.innerHTML = `
            <h2>Loader file not found</h2>
            <p>Check the loader URL configured for this game in games.js.</p>
            <a class="secondary-button" href="#game/${g.id}">Back to game details</a>
          `;
          return;
        }
        if (!retried && /subarray|UnityCache|cache/i.test(msg) && window.indexedDB) {
          indexedDB.deleteDatabase('jtech-webgl-cache');
          const req = indexedDB.deleteDatabase('UnityCache');
          req.onsuccess = () => launchUnity(true);
          req.onerror = () => launchUnity(true);
          req.onblocked = () => launchUnity(true);
          return;
        }
        const l = $('#unityLoading');
        if (!l) return;
        l.innerHTML = `
          <h2>Couldn’t load this build</h2>
          <p>Verify that the Unity build URLs are reachable and allow cross-origin requests.</p>
          <code>${escapeHtml(msg.slice(0, 180))}</code>
          <a class="secondary-button" href="#game/${g.id}">Back to game details</a>
        `;
      }
    };

    launchUnity();
  }

  function openTrailer(g) {
    const dialog = $('#trailerDialog');
    const video = $('#trailerVideo');
    if (!dialog || !video || !g.videoUrl) return;
    $('#trailerTitle').textContent = `${g.title} — Gameplay preview`;
    video.src = g.videoUrl;
    video.poster = g.cover;
    dialog.showModal();
    video.play().catch(() => {});
  }

  function closeTrailer() {
    const dialog = $('#trailerDialog');
    const video = $('#trailerVideo');
    if (!dialog || !video) return;
    video.pause();
    video.removeAttribute('src');
    video.load();
    if (dialog.open) dialog.close();
  }

  function initHeroAtmosphere() {
    const canvas = $('#heroCanvas');
    if (!canvas || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let width = 0;
    let height = 0;
    let rafId = 0;
    const particles = Array.from({ length: 34 }, () => ({
      x: Math.random(),
      y: Math.random(),
      r: 0.8 + Math.random() * 1.8,
      vx: (Math.random() - 0.5) * 0.00025,
      vy: -0.0002 - Math.random() * 0.0005,
      a: 0.15 + Math.random() * 0.45
    }));

    function resize() {
      const rect = canvas.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      width = Math.max(1, Math.floor(rect.width * dpr));
      height = Math.max(1, Math.floor(rect.height * dpr));
      canvas.width = width;
      canvas.height = height;
    }

    function draw() {
      ctx.clearRect(0, 0, width, height);
      for (const p of particles) {
        p.x += p.vx;
        p.y += p.vy;
        if (p.y < -0.02) {
          p.y = 1.02;
          p.x = Math.random();
        }
        if (p.x < 0) p.x = 1;
        if (p.x > 1) p.x = 0;

        ctx.beginPath();
        ctx.arc(p.x * width, p.y * height, p.r, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(255, 110, 74, ${p.a})`;
        ctx.fill();
      }
      rafId = requestAnimationFrame(draw);
    }

    resize();
    window.addEventListener('resize', resize, { passive: true });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) cancelAnimationFrame(rafId);
      else rafId = requestAnimationFrame(draw);
    });
    rafId = requestAnimationFrame(draw);
  }

  // Initialize
  renderHero();
  resetAutoplay();
  renderRail('#featuredRail', [...games.filter(g => g.featured)].reverse());
  renderCategories('#categoryGridPage');
  const filterChipsHtml = ['All games', ...categories]
    .map(c => `<button type="button" class="filter-chip ${c === 'All games' ? 'active' : ''}" data-filter="${escapeHtml(c)}">${escapeHtml(c)}</button>`)
    .join('');
  if ($('#filterRow')) $('#filterRow').innerHTML = filterChipsHtml;
  if ($('#discoverFilterRow')) $('#discoverFilterRow').innerHTML = filterChipsHtml;
  renderAll();
  syncLibrary();
  route();
  initHeroAtmosphere();
  registerServiceWorker();
  preloadPlayableGames();

  let hoverPreloadTimer;
  document.addEventListener('pointerenter', e => {
    const target = e.target.closest?.('[data-play],[data-detail]');
    if (!target) return;
    const id = target.dataset.play || target.dataset.detail;
    clearTimeout(hoverPreloadTimer);
    hoverPreloadTimer = setTimeout(() => prioritizeGamePreload(id), 120);
  }, true);

  window.addEventListener('hashchange', route);

  document.addEventListener('click', e => {
    const backBrowse = e.target.closest('[data-back-browse]');
    if (backBrowse) {
      location.hash = lastBrowseHash || '#discover';
      return;
    }
    const detail = e.target.closest('[data-detail]');
    if (detail) {
      location.hash = `#game/${detail.dataset.detail}`;
      return;
    }
    const play = e.target.closest('[data-play]');
    if (play) {
      location.hash = `#play/${play.dataset.play}`;
      return;
    }
    const save = e.target.closest('[data-save]');
    if (save) {
      const id = save.dataset.save;
      saved.has(id) ? saved.delete(id) : saved.add(id);
      syncLibrary();
      renderRail('#featuredRail', [...games.filter(g => g.featured)].reverse());
      renderAll(activeFilter, $('#searchInput').value);
      toast(saved.has(id) ? 'Saved to your library' : 'Removed from your library');
      route();
      return;
    }
    const filter = e.target.closest('[data-filter]');
    if (filter) {
      activeFilter = filter.dataset.filter;
      renderAll(activeFilter, $('#searchInput').value);
      return;
    }
    const cat = e.target.closest('[data-category]');
    if (cat) {
      activeFilter = cat.dataset.category;
      $('#searchInput').value = '';
      renderAll(activeFilter);
      location.hash = '#all-games';
      return;
    }
    const slide = e.target.closest('[data-slide]');
    if (slide) {
      slideIndex = Number(slide.dataset.slide);
      renderHero();
      resetAutoplay();
      return;
    }
    if (e.target.closest('#heroPrev')) {
      slideIndex--;
      renderHero();
      resetAutoplay();
      return;
    }
    if (e.target.closest('#heroNext')) {
      slideIndex++;
      renderHero();
      resetAutoplay();
      return;
    }
    const scroll = e.target.closest('[data-scroll]');
    if (scroll) {
      const rail = document.getElementById(scroll.dataset.scroll);
      rail.scrollBy({
        left: (scroll.dataset.dir === 'right' ? 1 : -1) * Math.max(320, rail.clientWidth * 0.72),
        behavior: 'smooth'
      });
      return;
    }
    const trailer = e.target.closest('[data-trailer]');
    if (trailer) {
      const g = gameById(trailer.dataset.trailer);
      if (g && g.videoUrl) openTrailer(g);
      else toast('Trailer coming soon');
      return;
    }
    if (e.target.closest('[data-clear-search]')) {
      $('#searchInput').value = '';
      renderAll('All games', '');
    }
  });

  $('#searchInput').addEventListener('input', e => {
    if (!location.hash.startsWith('#all-games')) location.hash = '#all-games';
    renderAll(activeFilter, e.target.value);
  });

  $('#menuToggle').onclick = () => setDrawerOpen(true);
  $('#menuClose').onclick = () => setDrawerOpen(false);
  $('#mobileScrim').onclick = () => setDrawerOpen(false);
  $('#closeTrailer').onclick = closeTrailer;
  $('#trailerDialog').addEventListener('click', e => {
    if (e.target === $('#trailerDialog')) closeTrailer();
  });
  $('#trailerDialog').addEventListener('close', closeTrailer);

  document.addEventListener('keydown', e => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      $('#searchInput').focus();
    }
    if (e.key === 'Escape') {
      setDrawerOpen(false);
    }
  });

  $('#hero').addEventListener('mouseenter', () => clearInterval(slideTimer));
  $('#hero').addEventListener('mouseleave', resetAutoplay);
  $('#hero').addEventListener('focusin', () => clearInterval(slideTimer));
  $('#hero').addEventListener('focusout', resetAutoplay);
})();
