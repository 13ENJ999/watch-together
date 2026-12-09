(() => {
  const $ = (id) => document.getElementById(id);
  const roomId = decodeURIComponent(location.pathname.split('/').filter(Boolean).pop());
  const socket = io({ autoConnect: false });
  // До этого момента раскладка ещё перестраивается после поворота: плеер меняет размер
  // и подгружает видео заново. В это время мелкие расхождения не правим перемоткой —
  // каждая перемотка сбивает загрузку, и видео начинает заедать.
  let layoutSettleUntil = 0;
  const markLayoutChange = () => { layoutSettleUntil = performance.now() + 3000; };

  // Страница всегда ровно по видимой части экрана: на iPhone клавиатура сдвигает
  // видимую область — подстраиваемся под неё, а любой сдвиг окна сразу возвращаем.
  (() => {
    const vv = window.visualViewport;
    const root = document.documentElement.style;
    const body = document.body;
    const box = $('messages');
    // Насколько переписка прокручена от низа, и вернуть её туда же несколько раз подряд:
    // iPhone перестраивает страницу не сразу, а за несколько кадров.
    // fb запоминаем при каждой прокрутке, а не в момент поворота: к тому времени
    // окно чата уже поменяло размер и место потеряно.
    let fb = 0;
    box.addEventListener('scroll', () => {
      fb = Math.max(0, box.scrollHeight - box.scrollTop - box.clientHeight);
    }, { passive: true });
    const restore = () => { box.scrollTop = box.scrollHeight - box.clientHeight - fb; };
    const keepBottom = () => [0, 50, 150, 300, 600].forEach((t) => setTimeout(restore, t));
    if (window.ResizeObserver) new ResizeObserver(restore).observe(box);
    // Высота без клавиатуры. innerHeight не годится: на части iPhone он сжимается вместе с ней.
    let full = 0, width = 0, relaying = false;
    const fit = () => {
      if (vv) {
        const w = Math.round(vv.width);
        if (w !== width) { width = w; full = 0; markLayoutChange(); } // повернули телефон
        full = Math.max(full, vv.height);
        root.setProperty('--vvh', `${vv.height}px`);
        const kb = full - vv.height > 120;
        // Без клавиатуры страница всегда от верха экрана: после поворота iPhone
        // иногда оставляет старый сдвиг, и всё съезжает вниз.
        root.setProperty('--vv-top', `${kb ? vv.offsetTop : 0}px`);
        if (!relaying && kb !== body.classList.contains('kb')) {
          // Клавиатура открылась — к последнему сообщению; закрылась — остаёмся где были.
          if (kb) fb = 0;
          body.classList.toggle('kb', kb);
          keepBottom();
        }
      }
      if (window.scrollX) window.scrollTo(0, window.scrollY);
    };
    fit();
    if (vv) { vv.addEventListener('resize', fit); vv.addEventListener('scroll', fit); }
    window.addEventListener('resize', fit);
    window.addEventListener('scroll', fit, { passive: true });

    // После поворота обратно Safari на iPhone оставляет раскладку кривой (пустое место
    // над чатом), а открыть и закрыть клавиатуру — помогает. Делаем то же самое сами:
    // на мгновение включаем раскладку «с клавиатурой» и возвращаем обычную.
    const portrait = matchMedia('(orientation: portrait)');
    const relayout = () => {
      if (relaying || !portrait.matches || body.classList.contains('kb')) return;
      relaying = true;
      body.classList.add('kb');
      // Таймер, а не кадры анимации: в фоне кадры не идут, и класс мог бы застрять.
      setTimeout(() => {
        body.classList.remove('kb');
        relaying = false;
        fit();
        keepBottom();
      }, 40);
    };
    // Safari досчитывает размеры после поворота с опозданием и не всегда сообщает об этом.
    let relayoutTimer = 0;
    // Поле ввода в фокусе — значит, клавиатура может быть открыта
    const typing = () => !!document.activeElement && document.activeElement.matches('input[type="text"]');
    const refit = () => {
      markLayoutChange();
      if (window.scrollY) window.scrollTo(0, 0);
      [50, 250, 600, 1200].forEach((t) => setTimeout(() => {
        if (window.scrollY) window.scrollTo(0, 0);
        // Во время поворота iPhone сначала сообщает новую ширину со старой высотой —
        // тогда «полная высота» запоминалась неверно и страница думала, что открыта клавиатура.
        // Без клавиатуры просто меряем заново.
        if (!typing()) width = 0;
        fit();
        restore();
      }, t));
      // Один раз, когда поворот уже закончился: refit вызывают сразу несколько событий,
      // поэтому каждое новое откладывает перестройку заново, а не добавляет ещё одну.
      clearTimeout(relayoutTimer);
      relayoutTimer = setTimeout(relayout, 700);
    };
    window.addEventListener('orientationchange', refit);
    portrait.addEventListener('change', refit);
    document.addEventListener('fullscreenchange', refit);
    document.addEventListener('webkitfullscreenchange', refit);
  })();

  let myName = '';
  let joined = false;
  // id вкладки: по нему отличаем свои сообщения (имена у людей могут совпадать)
  let myUid = sessionStorage.getItem('wt-uid');
  if (!myUid) {
    myUid = Math.random().toString(36).slice(2, 12);
    sessionStorage.setItem('wt-uid', myUid);
  }

  // Состояние комнаты, как мы его знаем. position — позиция на момент `at` (performance.now()).
  let state = { media: null, playing: false, position: 0, at: performance.now() };
  let player = null;
  let playerMediaKey = null;
  let applyToken = 0;

  // Локальный файл (режим «Свой файл»)
  let localFile = null;
  let localFileUrl = null;
  let localFileFor = null; // ключ медиа, для которого файл выбран вручную

  // Защита от «эха»: события плеера, вызванные нами самими, не отправляем на сервер
  let suppressUntil = 0;
  let lastSeekTarget = -10;
  const suppress = () => { suppressUntil = performance.now() + 800; };

  const expected = () =>
    state.playing ? state.position + (performance.now() - state.at) / 1000 : state.position;
  const mediaKey = (m) => (m ? `${m.type}:${m.src}` : null);

  // ---------- Плееры ----------

  class Html5Player {
    constructor(container, src, h) {
      const v = (this.el = document.createElement('video'));
      v.controls = true;
      v.playsInline = true;
      v.preload = 'auto';
      v.src = src;
      v.addEventListener('play', () => h.onPlay(v.currentTime));
      v.addEventListener('pause', () => h.onPause(v.currentTime));
      v.addEventListener('seeked', () => h.onSeek(v.currentTime));
      v.addEventListener('error', () =>
        h.onError('Не удалось загрузить видео. Проверь ссылку или формат: надёжнее всего работает .mp4 (H.264).'));
      container.append(v);
      this.ready = Promise.resolve();
    }
    play() { return this.el.play().then(() => true, () => false); }
    pause() { this.el.pause(); }
    seek(t) { this.el.currentTime = t; }
    time() { return this.el.currentTime; }
    paused() { return this.el.paused; }
    buffering() { return this.el.seeking || this.el.readyState < 3; }
    destroy() {
      this.el.pause();
      this.el.removeAttribute('src');
      this.el.load();
      this.el.remove();
    }
  }

  let ytApiPromise = null;
  function loadYouTubeApi() {
    if (!ytApiPromise) {
      ytApiPromise = new Promise((resolve) => {
        window.onYouTubeIframeAPIReady = () => resolve(window.YT);
        const s = document.createElement('script');
        s.src = 'https://www.youtube.com/iframe_api';
        document.head.append(s);
      });
    }
    return ytApiPromise;
  }

  class YouTubePlayer {
    constructor(container, videoId, h) {
      this.h = h;
      this.container = container;
      this.lastT = 0;
      this.lastAt = performance.now();
      this.ignoreJumpUntil = 0;
      // Должно ли видео сейчас идти. Нужно, чтобы понять состояние «подгружается» (3):
      // если поставить паузу во время подгрузки, YouTube так и остаётся в нём,
      // и раньше сайт считал такое видео играющим и больше не запускал — оно «залипало».
      this.wantPlay = false;
      const div = document.createElement('div');
      container.append(div);
      this.ready = loadYouTubeApi().then((YT) => new Promise((resolve) => {
        this.yt = new YT.Player(div, {
          videoId,
          width: '100%',
          height: '100%',
          playerVars: { playsinline: 1, rel: 0 },
          events: {
            onReady: () => resolve(),
            onStateChange: (e) => {
              if (e.data === YT.PlayerState.PLAYING) {
                this.wantPlay = true;
                h.onPlay(this.time());
              } else if (e.data === YT.PlayerState.PAUSED || e.data === YT.PlayerState.ENDED) {
                this.wantPlay = false;
                h.onPause(this.time());
              }
            },
            onError: () => h.onError('YouTube не даёт воспроизвести это видео здесь (возможно, автор запретил встраивание).'),
          },
        });
      }));
      // У YouTube API нет события перемотки — ловим «скачки» времени
      this.timer = setInterval(() => this.checkJump(), 500);
    }
    checkJump() {
      if (!this.yt || !this.yt.getCurrentTime) return;
      const now = performance.now();
      const t = this.time();
      const playing = this.yt.getPlayerState() === 1;
      const predicted = this.lastT + (playing ? (now - this.lastAt) / 1000 : 0);
      // Перемотка — это скачок вперёд или назад. Если видео просто подвисло (при повороте,
      // на плохом интернете), время отстаёт, но назад не идёт — это не перемотка, и раньше
      // такое «отставание» отправлялось всем и откатывало видео у всех.
      const jumped = t > predicted + 2 || t < this.lastT - 1;
      if (jumped && now > this.ignoreJumpUntil) this.h.onSeek(t);
      this.lastT = t;
      this.lastAt = now;
    }
    play() {
      this.wantPlay = true;
      this.yt.playVideo();
      return new Promise((r) => setTimeout(() => r(!this.paused()), 1500));
    }
    pause() {
      this.wantPlay = false;
      this.yt.pauseVideo();
    }
    seek(t) {
      this.ignoreJumpUntil = performance.now() + 1500;
      const s = this.yt.getPlayerState();
      this.yt.seekTo(t, true);
      // Ещё не запущенное видео YouTube после перемотки само начинает играть.
      // Если в комнате пауза, видео бы запустилось у всех — оставляем его на паузе
      // (если надо играть, syncPlayer сразу запустит его сам).
      if (s !== 1 && s !== 3 && s !== 2) this.yt.pauseVideo();
      this.lastT = t;
      this.lastAt = performance.now();
    }
    time() { return (this.yt && this.yt.getCurrentTime && this.yt.getCurrentTime()) || 0; }
    buffering() { return !!(this.yt && this.yt.getPlayerState && this.yt.getPlayerState() === 3); }
    paused() {
      const s = this.yt && this.yt.getPlayerState ? this.yt.getPlayerState() : -1;
      if (s === 1) return false; // играет
      if (s === 3) return !this.wantPlay; // подгружается: играет, только если должно
      return true;
    }
    destroy() {
      clearInterval(this.timer);
      if (this.yt && this.yt.destroy) this.yt.destroy();
      this.container.innerHTML = '';
    }
  }

  // VK Видео: официальный JS API плеера (https://dev.vk.com/ru/widgets/video)
  let vkApiPromise = null;
  function loadVkApi() {
    if (!vkApiPromise) {
      vkApiPromise = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = 'https://vk.ru/js/api/videoplayer.js';
        s.onload = () => resolve(window.VK);
        s.onerror = () => { vkApiPromise = null; reject(new Error('VK API')); };
        document.head.append(s);
      });
    }
    return vkApiPromise;
  }

  class VKPlayer {
    // src: "oid_id" или "oid_id_hash"
    constructor(container, src, h) {
      this.h = h;
      const [oid, id, hash] = src.split('_');
      const iframe = (this.iframe = document.createElement('iframe'));
      iframe.allow = 'autoplay; encrypted-media; fullscreen; picture-in-picture;';
      iframe.allowFullscreen = true;
      iframe.src = `https://vk.ru/video_ext.php?oid=${encodeURIComponent(oid)}&id=${encodeURIComponent(id)}` +
        (hash ? `&hash=${encodeURIComponent(hash)}` : '') + '&hd=3&js_api=1';
      container.append(iframe);

      this.st = { state: 'uninited', time: 0 };
      this.stAt = performance.now();
      this.ignoreJumpUntil = 0;
      // Когда VK последний раз сообщил время. Пока видео идёт, он сообщает его постоянно;
      // если давно молчит — видео подвисло и подгружается (своего события об этом у VK нет).
      this.tickAt = performance.now();
      this.gotTicks = false; // присылает ли этот плеер время вообще
      // Наша перемотка, которую VK ещё не выполнил: пока она идёт, VK присылает старое время,
      // и раньше это принималось за перемотку назад и отправлялось всем — видео заедало у всех.
      this.seekTarget = null;
      this.seekUntil = 0;

      this.ready = loadVkApi().then((VK) => new Promise((resolve) => {
        const vk = (this.vk = VK.VideoPlayer(iframe));
        // Обновить, что знаем о плеере. Пока наша перемотка не дошла, VK присылает
        // старое время — его не берём, только состояние (идёт / пауза).
        const upd = (s) => {
          if (!s || typeof s.time !== 'number') return;
          if (this.seekPending()) {
            if (Math.abs(s.time - this.seekTarget) >= 2) {
              if (s.state) this.st = { ...this.st, state: s.state };
              return;
            }
            this.seekTarget = null;
          }
          this.st = s;
          this.stAt = performance.now();
        };
        vk.on('inited', (s) => { upd(s); resolve(); });
        vk.on('timeupdate', (s) => {
          if (!s || typeof s.time !== 'number') return;
          const now = performance.now();
          this.tickAt = now;
          this.gotTicks = true;
          if (this.seekPending() && Math.abs(s.time - this.seekTarget) >= 2) { upd(s); return; }
          const predicted = this.time();
          const prev = this.st.time;
          upd(s);
          // У VK нет события перемотки — ловим «скачки» времени. Подвисание (время отстало,
          // но назад не пошло) — не перемотка, иначе оно откатывало видео у всех.
          const jumped = this.st.time > predicted + 2 || this.st.time < prev - 1;
          if (jumped && performance.now() > this.ignoreJumpUntil) {
            h.onSeek(this.st.time);
          }
        });
        vk.on('started', (s) => { upd(s); h.onPlay(this.time()); });
        vk.on('resumed', (s) => { upd(s); h.onPlay(this.time()); });
        vk.on('paused', (s) => { upd(s); h.onPause(this.time()); });
        vk.on('ended', (s) => { upd(s); h.onPause(this.time()); });
        vk.on('error', (s) => {
          upd(s);
          h.onError('VK не даёт воспроизвести это видео здесь. Возможно, оно закрытое или автор запретил встраивание — попробуй вставить код из кнопки «Экспортировать» в VK.');
        });
        // Подстраховка, если событие inited пришло раньше подписки
        setTimeout(resolve, 8000);
      }), () => h.onError('Не удалось загрузить плеер VK. Возможно, его блокирует браузер или расширение.'));
    }
    play() {
      if (!this.vk) return Promise.resolve(false);
      this.vk.play();
      return new Promise((r) => setTimeout(() => r(!this.paused()), 3000));
    }
    pause() { if (this.vk) this.vk.pause(); }
    seek(t) {
      if (!this.vk) return;
      this.ignoreJumpUntil = performance.now() + 2000;
      this.seekTarget = t;
      this.seekUntil = performance.now() + 6000;
      this.vk.seek(t);
      this.st = { ...this.st, time: t };
      this.stAt = performance.now();
    }
    time() {
      // Между сообщениями VK досчитываем время сами, но не дальше 2,5 с: если видео подвисло,
      // честнее показать, что оно отстаёт, чем делать вид, что всё идёт.
      const playing = this.st.state === 'playing';
      const elapsed = (performance.now() - this.stAt) / 1000;
      const ahead = playing ? (this.gotTicks ? Math.min(elapsed, 2.5) : elapsed) : 0;
      return this.st.time + ahead;
    }
    seekPending() {
      if (this.seekTarget !== null && performance.now() > this.seekUntil) this.seekTarget = null;
      return this.seekTarget !== null;
    }
    paused() { return this.st.state !== 'playing'; }
    buffering() {
      return this.seekPending() ||
        (this.gotTicks && this.st.state === 'playing' && performance.now() - this.tickAt > 2500);
    }
    destroy() {
      if (this.vk && this.vk.destroy) this.vk.destroy();
      this.iframe.remove();
    }
  }

  // ---------- Синхронизация ----------

  // Паузы, которые ставит не человек, а сам телефон или браузер, другим не отправляем:
  // - сайт ушёл в фон (заблокировали экран, переключились в другое приложение) —
  //   iPhone сам останавливает видео, и раньше пауза включалась у всех;
  // - мы сами запустили или перемотали видео, и плеер после этого встал на паузу
  //   (браузер не дал запустить со звуком, YouTube не дождался подгрузки и т. п.).
  //   Такие паузы не считаем, пока видео снова не пойдёт (но не дольше 5 секунд),
  //   а сверка с сервером потом снова его запустит или покажет кнопку запуска.
  let hiddenAt = -1e9;
  let autoUntil = 0;
  const markAuto = () => { autoUntil = performance.now() + 5000; };
  const markHidden = () => { hiddenAt = performance.now(); };
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) markHidden();
    else requestSync(false); // вернулись — догоняем остальных
  });
  window.addEventListener('pagehide', markHidden);
  window.addEventListener('blur', () => { if (document.hidden) markHidden(); });

  const handlers = {
    onPlay: (t) => { autoUntil = 0; $('unblock').hidden = true; onLocal('play', t); },
    onPause: (t) => {
      const at = performance.now();
      // И в первые секунды после поворота: плеер (особенно VK) может сам встать на паузу,
      // пока меняет размер. Если видео так и останется стоять, сверка его снова запустит.
      if (document.hidden || at < suppressUntil || at < autoUntil || at < layoutSettleUntil) return;
      // Телефон может сначала остановить видео, а уже потом сообщить, что сайт скрыт:
      // ждём чуть-чуть и проверяем ещё раз.
      setTimeout(() => {
        if (document.hidden || hiddenAt >= at - 200) return;
        onLocal('pause', t, at);
      }, 400);
    },
    onSeek: (t) => onLocal('seek', t),
    onError: (msg) => showError(msg),
  };

  // Плеер, который уже заменили другим, иногда ещё присылает события (например,
  // «пауза» при удалении старого видео) — они не должны трогать новое видео.
  function handlersFor(getPlayer) {
    const h = {};
    Object.keys(handlers).forEach((k) => {
      h[k] = (...a) => { if (getPlayer() === player) handlers[k](...a); };
    });
    return h;
  }

  function onLocal(action, time, at = performance.now()) {
    if (!state.media || !joined || at < suppressUntil) return;
    if (action === 'play' && state.playing) return;
    if (action === 'pause' && !state.playing) return;
    if (action === 'seek' &&
        (Math.abs(time - expected()) < 1.5 || Math.abs(time - lastSeekTarget) < 0.5)) return;

    $('unblock').hidden = true;
    if (action === 'play') state.playing = true;
    if (action === 'pause') state.playing = false;
    state.position = time;
    state.at = performance.now();
    socket.emit('control', { action, time });
  }

  async function applyState(s) {
    const token = ++applyToken;
    state = { media: s.media, playing: s.playing, position: s.position, at: performance.now() };
    renderNowPlaying();
    if (mediaKey(s.media) !== playerMediaKey) loadMedia(s.media);
    if (!player) return;
    await player.ready;
    if (token !== applyToken) return;
    syncPlayer(true);
  }

  // Когда последний раз сами перематывали, чтобы догнать остальных
  let lastCorrection = -1e9;

  function syncPlayer(force) {
    // Пока плеер не готов, его команды не работают (а у YouTube — падают с ошибкой)
    if (!player || !player.isReady || !state.media) return;
    if (!player.paused()) $('unblock').hidden = true;
    const now = performance.now();
    const target = expected();
    const diff = Math.abs(player.time() - target);
    // force — пришла команда от участника (запуск, пауза, перемотка, новое видео): выполняем точно.
    // Иначе это фоновая сверка: подтягиваемся, только если видео не подгружается, раскладка
    // не перестраивается после поворота и мы недавно уже не перематывали. Иначе на слабом
    // интернете получалась петля: перемотка → подгрузка → снова отстали → снова перемотка.
    const calm = !player.buffering() && now > layoutSettleUntil && now - lastCorrection > 8000;
    // Фоновая подстройка — только от 2,5 с: перемотка сама занимает время, и после неё видео
    // всё равно отстаёт на секунду-другую. С меньшим порогом оно дёргалось каждые несколько секунд.
    if ((force && diff > 0.3) || (diff > 2.5 && calm) || (diff > 8 && now - lastCorrection > 6000)) {
      suppress();
      lastSeekTarget = target;
      lastCorrection = now;
      markAuto();
      player.seek(target);
    }
    if (state.playing && player.paused()) {
      suppress();
      const p = player;
      markAuto();
      Promise.resolve().then(() => p.play()).catch(() => false).then((ok) => {
        if (!ok && p === player && state.playing && p.paused()) $('unblock').hidden = false;
      });
    } else if (!state.playing && !player.paused()) {
      suppress();
      player.pause();
    }
  }

  function loadMedia(m) {
    if (player) player.destroy();
    player = null;
    $('player').innerHTML = '';
    $('placeholder').hidden = !!m;
    document.body.classList.toggle('no-media', !m);
    $('filePrompt').hidden = true;
    $('playerError').hidden = true;
    $('unblock').hidden = true;
    playerMediaKey = mediaKey(m);
    if (!m) return;
    let created = null;
    const handlers = handlersFor(() => created);

    if (m.type === 'youtube') {
      player = new YouTubePlayer($('player'), m.src, handlers);
    } else if (m.type === 'vk') {
      player = new VKPlayer($('player'), m.src, handlers);
    } else if (m.type === 'url') {
      player = new Html5Player($('player'), m.src, handlers);
    } else if (m.type === 'file') {
      const haveFile = localFile && (localFile.name === m.src || localFileFor === playerMediaKey);
      if (!haveFile) {
        $('fileName').textContent = m.src;
        $('filePrompt').hidden = false;
        return;
      }
      player = new Html5Player($('player'), localFileUrl, handlers);
    }
    created = player;
    const p = player;
    p.ready.then(() => { p.isReady = true; });
  }

  function useLocalFile(f) {
    if (localFileUrl) URL.revokeObjectURL(localFileUrl);
    localFile = f;
    localFileUrl = URL.createObjectURL(f);
  }

  // Каждые 3 секунды сверяемся с сервером и подтягиваемся, если разошлись
  function requestSync(force) {
    if (!joined || !socket.connected || !state.media || !player) return;
    const sentAt = performance.now();
    const key = mediaKey(state.media);
    socket.emit('sync', (s) => {
      if (!s || mediaKey(s.media) !== key || mediaKey(state.media) !== key) return;
      const halfRtt = (performance.now() - sentAt) / 2000;
      state.playing = s.playing;
      state.position = s.playing ? s.position + halfRtt : s.position;
      state.at = performance.now();
      syncPlayer(force);
    });
  }
  setInterval(() => requestSync(false), 3000);

  // ---------- Интерфейс ----------

  function showError(msg) {
    $('playerError').textContent = msg;
    $('playerError').hidden = false;
  }

  function renderNowPlaying(note) {
    const m = state.media;
    $('nowPlaying').textContent = m ? `Сейчас: ${m.title}${note ? ' · ' + note : ''}` : (note || '');
    $('skipBtn').hidden = !m;
    $('skipTop').hidden = !m;
    if (note && m) showToast(note);
  }

  let toastTimer = null;
  function showToast(text) {
    const t = $('toast');
    t.textContent = text;
    t.hidden = false;
    t.classList.remove('fade');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      t.classList.add('fade');
      toastTimer = setTimeout(() => { t.hidden = true; }, 400);
    }, 2500);
  }

  function parseYouTube(raw) {
    try {
      const u = new URL(raw);
      const host = u.hostname.replace(/^www\.|^m\./, '');
      if (host === 'youtu.be') return u.pathname.slice(1, 12) || null;
      if (host.endsWith('youtube.com')) {
        if (u.searchParams.get('v')) return u.searchParams.get('v');
        const m = u.pathname.match(/\/(embed|shorts|live)\/([\w-]{11})/);
        if (m) return m[2];
      }
    } catch (e) { /* не URL */ }
    return null;
  }

  // Понимает: vkvideo.ru/video-1_2, vk.com/video-1_2, vk.com/...?z=video-1_2, клипы,
  // а также ссылку video_ext.php или целый код iframe из кнопки «Экспортировать» (тогда берём и hash)
  function parseVk(raw) {
    const ext = raw.match(/video_ext\.php\?([^"'\s<>]+)/);
    if (ext) {
      const p = new URLSearchParams(ext[1].replace(/&amp;/g, '&'));
      const oid = p.get('oid');
      const id = p.get('id');
      const hash = p.get('hash');
      if (/^-?\d+$/.test(oid || '') && /^\d+$/.test(id || '')) {
        return [oid, id, /^\w+$/.test(hash || '') ? hash : null].filter(Boolean).join('_');
      }
    }
    const m = raw.match(/(?:vk\.com|vk\.ru|vkvideo\.ru)\/.*?(?:video|clip)(-?\d+)_(\d+)/i);
    return m ? `${m[1]}_${m[2]}` : null;
  }

  $('mediaForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const url = $('mediaUrl').value.trim();
    if (!url) return;
    const yt = parseYouTube(url);
    const vk = !yt && parseVk(url);
    if (yt) {
      socket.emit('media:set', { type: 'youtube', src: yt, title: `YouTube (${yt})` });
    } else if (vk) {
      socket.emit('media:set', { type: 'vk', src: vk, title: `VK Видео (${vk.split('_').slice(0, 2).join('_')})` });
    } else if (/^https?:\/\//i.test(url)) {
      let title = url;
      try { title = decodeURIComponent(new URL(url).pathname.split('/').pop()) || url; } catch (err) { /* оставим url */ }
      socket.emit('media:set', { type: 'url', src: url, title });
    } else {
      alert('Нужна ссылка, начинающаяся с http:// или https://');
      return;
    }
    $('mediaUrl').value = '';
    $('mediaUrl').blur();
    document.body.classList.remove('show-media');
  });

  // Телефон: панель «поставить видео» и список участников открываются по кнопкам
  $('addBtn').addEventListener('click', () => {
    const open = document.body.classList.toggle('show-media');
    document.body.classList.remove('show-users');
    if (open) $('mediaUrl').focus();
  });
  $('usersBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    document.body.classList.toggle('show-users');
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.users')) document.body.classList.remove('show-users');
  });

  $('fileInput').addEventListener('change', (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    useLocalFile(f);
    localFileFor = null;
    socket.emit('media:set', { type: 'file', src: f.name, title: f.name });
    document.body.classList.remove('show-media');
  });

  $('filePromptInput').addEventListener('change', (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f || !state.media || state.media.type !== 'file') return;
    useLocalFile(f);
    localFileFor = mediaKey(state.media);
    loadMedia(state.media);
    if (player) player.ready.then(() => syncPlayer(true));
  });

  function askSkip() {
    if (!state.media) return;
    if (confirm(`Скипнуть «${state.media.title}» у всех?`)) socket.emit('media:skip');
  }
  $('skipBtn').addEventListener('click', askSkip);
  $('skipTop').addEventListener('click', askSkip);

  $('unblock').addEventListener('click', () => {
    $('unblock').hidden = true;
    syncPlayer(true);
  });

  $('copyLink').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(location.href);
      $('copyLabel').textContent = 'Скопировано!';
      $('copyLink').classList.add('copied');
    } catch (e) {
      prompt('Скопируй ссылку:', location.href);
    }
    setTimeout(() => {
      $('copyLabel').textContent = 'Скопировать ссылку';
      $('copyLink').classList.remove('copied');
    }, 1500);
  });

  // ---------- Чат ----------

  const chatInput = $('chatInput');
  let replyTo = null; // { id, name, text }
  let unread = 0;
  let baseTitle = document.title;
  const defaultTitle = document.title;

  // Текст сообщения: ссылки делаем кликабельными (без innerHTML — защита от XSS)
  function renderText(el, text) {
    const re = /https?:\/\/[^\s<>"]+/g;
    let last = 0;
    let match;
    while ((match = re.exec(text))) {
      // не захватываем завершающую пунктуацию: "смотри https://x.ru/a."
      const url = match[0].replace(/[.,!?;:)\]]+$/, '');
      if (match.index > last) el.append(text.slice(last, match.index));
      const a = document.createElement('a');
      a.href = url;
      a.textContent = url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      el.append(a);
      last = match.index + url.length;
      re.lastIndex = last;
    }
    if (last < text.length) el.append(text.slice(last));
  }

  function flashMessage(id) {
    const el = $('messages').querySelector(`[data-id="${id}"]`);
    if (!el) return;
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    el.classList.remove('flash');
    void el.offsetWidth; // перезапуск анимации
    el.classList.add('flash');
  }

  function startReply(m) {
    replyTo = { id: m.id, name: m.name, text: m.text };
    $('replyName').textContent = m.name;
    $('replyText').textContent = m.text;
    $('replyBar').hidden = false;
    chatInput.focus();
  }

  function cancelReply() {
    replyTo = null;
    $('replyBar').hidden = true;
  }

  let reactionSet = ['👍', '❤️', '😂', '😮', '😢', '🔥'];
  let openPicker = null;

  function closePicker() {
    if (openPicker) openPicker.remove();
    openPicker = null;
  }
  document.addEventListener('click', (e) => {
    if (openPicker && !e.target.closest('.picker, .react-btn')) closePicker();
  });

  function showPicker(btn, m) {
    closePicker();
    const picker = document.createElement('div');
    picker.className = 'picker';
    reactionSet.forEach((emoji) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = emoji;
      keepKeyboard(b);
      b.addEventListener('click', () => {
        socket.emit('react', { id: m.id, emoji });
        closePicker();
      });
      picker.append(b);
    });
    btn.parentElement.append(picker);
    openPicker = picker;
  }

  function renderReactions(div, m) {
    if (div._m) div._m.reactions = m.reactions;
    let box = div.querySelector('.reactions');
    const entries = Object.entries(m.reactions || {});
    if (!entries.length) {
      if (box) box.remove();
      return;
    }
    if (!box) {
      box = document.createElement('div');
      box.className = 'reactions';
      div.append(box);
    }
    box.innerHTML = '';
    entries.forEach(([emoji, users]) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'reaction' + (users.some((u) => u.uid === myUid) ? ' on' : '');
      b.title = users.map((u) => u.name).join(', ');
      b.textContent = `${emoji} ${users.length}`;
      keepKeyboard(b);
      b.addEventListener('click', () => socket.emit('react', { id: m.id, emoji }));
      box.append(b);
    });
  }

  function updateReactions({ id, reactions }) {
    const div = $('messages').querySelector(`[data-id="${id}"]`);
    if (div) renderReactions(div, { id, reactions });
  }

  // Жесты: двойной клик/тап — лайк, свайп (или перетаскивание мышью) влево — ответить
  const SWIPE_DISTANCE = 60;
  function enableGestures(div, m) {
    let sx = 0, sy = 0, tracking = false, dragging = false, dx = 0, swiped = false;
    let lastTap = 0;

    const reset = () => {
      div.classList.remove('swiping', 'armed');
      div.style.transform = '';
    };

    div.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (e.target.closest('a, button, .quote')) return;
      tracking = true; dragging = false; dx = 0;
      sx = e.clientX; sy = e.clientY;
    });

    div.addEventListener('pointermove', (e) => {
      if (!tracking) return;
      dx = e.clientX - sx;
      const dy = e.clientY - sy;
      if (!dragging) {
        if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) { tracking = false; return; }
        if (dx < -10 && Math.abs(dx) > Math.abs(dy)) {
          dragging = true;
          div.setPointerCapture(e.pointerId);
          div.classList.add('swiping');
          getSelection().removeAllRanges();
        } else return;
      }
      const shift = Math.max(dx, -SWIPE_DISTANCE * 1.6);
      div.style.transform = `translateX(${Math.min(0, shift)}px)`;
      div.classList.toggle('armed', dx < -SWIPE_DISTANCE);
    });

    const end = (e) => {
      if (!tracking) return;
      tracking = false;
      if (!dragging) return;
      dragging = false;
      swiped = true;
      setTimeout(() => { swiped = false; }, 50);
      const reply = e.type === 'pointerup' && dx < -SWIPE_DISTANCE;
      reset();
      if (reply) startReply(m);
    };
    div.addEventListener('pointerup', end);
    div.addEventListener('pointercancel', end);

    // Двойной клик/тап (свой счётчик: на телефонах dblclick ненадёжен)
    div.addEventListener('click', (e) => {
      if (swiped || e.target.closest('a, button, .quote')) return;
      const now = Date.now();
      if (now - lastTap < 350) {
        lastTap = 0;
        getSelection().removeAllRanges();
        const mine = ((div._m.reactions || {})['❤️'] || []).some((u) => u.uid === myUid);
        if (!mine) socket.emit('react', { id: m.id, emoji: '❤️' });
        div.classList.remove('liked');
        void div.offsetWidth;
        div.classList.add('liked');
      } else lastTap = now;
    });
  }

  // Иконки рисуем сами: символы ↩ и ☺ телефоны превращают в эмодзи
  const ICON_REPLY = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M9 14 4 9l5-5"/><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/></svg>';
  const ICON_REACT = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2"/><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M8.5 14.5a4.5 4.5 0 0 0 7 0"/><circle cx="9" cy="9.75" r="1.25" fill="currentColor"/><circle cx="15" cy="9.75" r="1.25" fill="currentColor"/></svg>';

  function addMessage(m) {
    const box = $('messages');
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    const mine = !m.system && m.uid === myUid;
    const div = document.createElement('div');
    div.className = 'msg' + (m.system ? ' system' : '') + (mine ? ' mine' : '');
    if (m.id) div.dataset.id = m.id;

    if (m.replyTo) {
      const q = document.createElement('div');
      q.className = 'quote';
      const qn = document.createElement('b');
      qn.textContent = m.replyTo.name;
      q.append(qn, ' ', m.replyTo.text);
      q.title = 'Перейти к сообщению';
      q.addEventListener('click', () => flashMessage(m.replyTo.id));
      div.append(q);
    }

    if (!m.system) {
      const name = document.createElement('b');
      name.className = 'author';
      name.textContent = m.name;
      div.append(name, ' ');
    }
    const text = document.createElement('span');
    renderText(text, m.text);
    const time = document.createElement('span');
    time.className = 'time';
    time.textContent = new Date(m.ts).toLocaleTimeString('ru', { hour: '2-digit', minute: '2-digit' });
    div.append(text, time);

    if (!m.system && m.id) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'reply-btn';
      btn.title = 'Ответить';
      btn.innerHTML = ICON_REPLY;
      keepKeyboard(btn);
      btn.addEventListener('click', () => startReply(m));
      const rbtn = document.createElement('button');
      rbtn.type = 'button';
      rbtn.className = 'reply-btn react-btn';
      rbtn.title = 'Реакция';
      rbtn.innerHTML = ICON_REACT;
      keepKeyboard(rbtn);
      rbtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (openPicker && openPicker.parentElement === div) closePicker();
        else showPicker(rbtn, m);
      });
      div.append(btn, rbtn);
      renderReactions(div, m);
      div._m = m;
      enableGestures(div, m);
    }

    box.append(div);
    if (nearBottom || mine) box.scrollTop = box.scrollHeight;
    // Пересчитать, где мы относительно низа: переписка выросла, даже если не прокручивали
    else box.dispatchEvent(new Event('scroll'));

    if (!m.system && !mine && document.hidden) {
      unread++;
      document.title = `(${unread}) ${baseTitle}`;
    }
  }

  // ---------- Телефон боком: видео на весь экран, чат поверх ----------

  const landscape = matchMedia('(orientation: landscape) and (max-height: 520px)');
  let chatBadgeCount = 0;
  const chatCollapsed = () => landscape.matches && document.body.classList.contains('chat-hidden');

  function setChatBadge(n) {
    chatBadgeCount = n;
    const b = $('chatBadge');
    b.textContent = n > 99 ? '99+' : n;
    b.hidden = !n;
    if (n) { b.classList.remove('pop'); void b.offsetWidth; b.classList.add('pop'); }
  }

  $('chatToggle').addEventListener('click', () => {
    const hidden = document.body.classList.toggle('chat-hidden');
    if (hidden) chatInput.blur();
    else {
      setChatBadge(0);
      $('messages').scrollTop = $('messages').scrollHeight;
    }
  });

  // Полноэкранный режим: браузер разрешает его только после касания,
  // поэтому если при повороте не вышло — включаем на первое касание экрана.
  let wantFullscreen = false;
  const fsElement = () => document.fullscreenElement || document.webkitFullscreenElement;
  function enterFullscreen() {
    const el = document.documentElement;
    const req = el.requestFullscreen || el.webkitRequestFullscreen;
    if (!req || fsElement()) { wantFullscreen = false; return; }
    try {
      const p = req.call(el, { navigationUI: 'hide' });
      wantFullscreen = false;
      if (p && p.catch) p.catch(() => { wantFullscreen = true; });
    } catch (e) { wantFullscreen = true; }
  }
  function exitFullscreen() {
    wantFullscreen = false;
    if (!fsElement()) return;
    (document.exitFullscreen || document.webkitExitFullscreen).call(document).catch?.(() => {});
  }
  function onOrientation() {
    if (landscape.matches) {
      if (joined) enterFullscreen();
    } else {
      exitFullscreen();
      if (chatBadgeCount) setChatBadge(0);
    }
  }
  landscape.addEventListener('change', onOrientation);
  document.addEventListener('pointerup', () => {
    if (wantFullscreen && landscape.matches) enterFullscreen();
  }, true);

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      unread = 0;
      document.title = baseTitle;
    }
  });

  // «Печатает…»
  const typers = new Map(); // name -> timeout
  function renderTyping() {
    const names = [...typers.keys()];
    $('typing').textContent = !names.length ? ''
      : names.length === 1 ? `${names[0]} печатает…`
      : `${names.slice(0, -1).join(', ')} и ${names[names.length - 1]} печатают…`;
  }
  function setTyping({ name, typing }) {
    clearTimeout(typers.get(name));
    if (typing) typers.set(name, setTimeout(() => { typers.delete(name); renderTyping(); }, 5000));
    else typers.delete(name);
    renderTyping();
  }

  let typingSent = false;
  let typingTimer = null;
  function stopTyping() {
    clearTimeout(typingTimer);
    if (typingSent) socket.emit('typing', false);
    typingSent = false;
  }
  chatInput.addEventListener('input', () => {
    if (!chatInput.value.trim()) return stopTyping();
    if (!typingSent) {
      socket.emit('typing', true);
      typingSent = true;
    }
    clearTimeout(typingTimer);
    typingTimer = setTimeout(stopTyping, 3000);
  });

  // Кнопка не должна забирать фокус у поля ввода — иначе на телефоне закрывается клавиатура
  function keepKeyboard(btn) {
    btn.addEventListener('pointerdown', (e) => e.preventDefault());
    btn.addEventListener('mousedown', (e) => e.preventDefault());
  }
  keepKeyboard($('sendBtn'));
  keepKeyboard($('replyCancel'));

  $('replyCancel').addEventListener('click', () => {
    cancelReply();
    chatInput.focus();
  });

  chatInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && replyTo) cancelReply();
  });

  function renderUsers(users) {
    const list = $('userList');
    list.innerHTML = '';
    $('userCount').textContent = users.length;
    users.forEach((u) => {
      const chip = document.createElement('span');
      chip.className = 'chip';
      chip.textContent = u;
      list.append(chip);
    });
  }

  $('chatForm').addEventListener('submit', (e) => {
    e.preventDefault();
    chatInput.focus(); // держим клавиатуру открытой
    const text = chatInput.value.trim();
    if (!text) return;
    socket.emit('chat', { text, replyTo: replyTo && replyTo.id });
    chatInput.value = '';
    typingSent = false; // сервер сам снимает «печатает» при отправке
    clearTimeout(typingTimer);
    cancelReply();
  });

  // Вход в комнату (клик заодно разрешает браузеру автозапуск видео со звуком)
  $('nameInput').value = localStorage.getItem('wt-name') || '';
  $('nameInput').focus();
  $('joinForm').addEventListener('submit', (e) => {
    e.preventDefault();
    myName = $('nameInput').value.trim().slice(0, 32) || 'Гость';
    localStorage.setItem('wt-name', myName);
    $('joinOverlay').hidden = true;
    joined = true;
    socket.connect();
    // Запоминаем комнату для списка «Недавние» на главной
    try {
      const all = JSON.parse(localStorage.getItem('wt-rooms') || '[]');
      const old = all.find((r) => r.id === roomId);
      const rooms = all.filter((r) => r.id !== roomId);
      rooms.unshift({ id: roomId, at: Date.now(), title: (old && old.title) || '' });
      localStorage.setItem('wt-rooms', JSON.stringify(rooms.slice(0, 10)));
    } catch (err) { /* без истории */ }
    if (landscape.matches) enterFullscreen();
    // На телефоне не открываем клавиатуру сразу после входа
    if (matchMedia('(pointer: fine)').matches) chatInput.focus();
  });

  // ---------- Название комнаты ----------
  // Общее для всех: хранится на сервере. Ещё запоминаем его у себя (wt-rooms),
  // чтобы показать в «Недавних» и вернуть, если сервер перезапускался.

  let roomName = '';
  function savedRoomName() {
    try {
      const r = JSON.parse(localStorage.getItem('wt-rooms') || '[]').find((x) => x.id === roomId);
      return (r && r.title) || '';
    } catch (err) { return ''; }
  }
  function renderRoomName(n) {
    roomName = n || '';
    $('roomNameText').textContent = roomName || 'Без названия';
    $('roomName').classList.toggle('empty', !roomName);
    baseTitle = roomName ? `${roomName} · Watch Together` : defaultTitle;
    document.title = (unread ? `(${unread}) ` : '') + baseTitle;
    try {
      const rooms = JSON.parse(localStorage.getItem('wt-rooms') || '[]');
      const r = rooms.find((x) => x.id === roomId);
      if (r && r.title !== roomName) { r.title = roomName; localStorage.setItem('wt-rooms', JSON.stringify(rooms)); }
    } catch (err) { /* без истории */ }
  }
  renderRoomName(savedRoomName());
  $('roomName').addEventListener('click', () => {
    const n = prompt('Название комнаты (видят все):', roomName);
    if (n === null) return;
    const v = n.trim().slice(0, 60);
    if (v !== roomName) socket.emit('room:name', { name: v });
  });

  // ---------- Сокет ----------

  const reasonText = { play: '▶ запуск', pause: '⏸ пауза', seek: '⏩ перемотка', skip: '⏭ скип' };

  socket.on('connect', () => {
    $('status').classList.add('online');
    socket.emit('join', { roomId, name: myName, uid: myUid });
  });
  socket.on('disconnect', () => $('status').classList.remove('online'));

  socket.on('init', ({ state: s, messages, users, reactions, name }) => {
    if (reactions) reactionSet = reactions;
    // Сервер забыл название (перезапуск) — возвращаем то, что помним
    const saved = savedRoomName();
    if (!name && saved) socket.emit('room:name', { name: saved, restore: true });
    else renderRoomName(name);
    $('messages').innerHTML = '';
    messages.forEach(addMessage);
    renderUsers(users);
    applyState(s);
  });

  socket.on('state', (s) => {
    applyState(s);
    if (s.by && reasonText[s.reason]) renderNowPlaying(`${reasonText[s.reason]} — ${s.by}`);
  });
  socket.on('users', renderUsers);
  socket.on('room:name', ({ name }) => renderRoomName(name));
  socket.on('chat', (m) => {
    addMessage(m);
    if (!m.system && m.uid !== myUid && chatCollapsed()) setChatBadge(chatBadgeCount + 1);
  });
  socket.on('reactions', updateReactions);
  socket.on('typing', setTyping);
})();
