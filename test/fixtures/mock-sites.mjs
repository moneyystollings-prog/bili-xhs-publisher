import http from 'node:http';

function createInitialState() {
  return {
    bili: {
      visited: false,
      publishClicked: false,
      lastTitle: '',
      lastBodyText: '',
      lastImageCount: 0,
      imagePositionOrder: null
    },
    xhs: {
      visited: false,
      tabSwitchedToImage: false,
      tooltipDismissed: false,
      tagPopupTriggered: false,
      videoInputUsed: false,
      publishClicked: false,
      lastTitle: '',
      lastBodyText: '',
      lastImageCount: 0
    }
  };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function renderBiliShellHtml(search, scenario = '') {
  const authModalHtml =
    scenario === 'auth-modal'
      ? `<div id="bili-login-modal" class="modal login-modal" role="dialog" style="position:fixed;inset:0;background:rgba(0,0,0,0.45);display:flex;align-items:center;justify-content:center;z-index:1000;">
           <div style="background:#fff;padding:24px;border-radius:8px;">
             <h3>登录 bilibili</h3>
             <p>登录状态已过期，请扫码登录继续发布</p>
           </div>
         </div>`
      : '';
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>创作中心 - 专栏投稿 (Mock)</title></head>
<body>
  <header>Bilibili 创作中心 (Mock)</header>
  ${authModalHtml}
  <main>
    <iframe id="bili-editor-frame" src="/bili/york/read-editor${search}" style="width:100%;height:720px;border:1px solid #ddd;"></iframe>
  </main>
</body>
</html>`;
}

function renderBiliEditorHtml(scenario) {
  if (scenario === 'broken') {
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>编辑器异常</title></head>
<body><div id="broken-banner">系统维护中，编辑器暂时不可用</div></body>
</html>`;
  }

  const isTier3TextArea = scenario === 'tier3-textarea';
  const dynamicFileChooser = scenario === 'no-iframe-filechooser';
  const initialFileInput = dynamicFileChooser
    ? ''
    : '<input id="bili-file-input" type="file" accept="image/png,image/jpeg,image/webp" multiple style="display:none" />';
  const bodyEditorHtml = isTier3TextArea
    ? '<textarea id="bili-editor" aria-label="正文" style="width:100%;min-height:180px;"></textarea><div id="bili-preview-imgs"></div>'
    : '<div id="bili-editor" class="ProseMirror" contenteditable="true" role="textbox" aria-label="正文"></div>';

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>专栏编辑器</title>
  <style>
    body { font-family: sans-serif; padding: 16px; }
    #bili-title { width: 100%; padding: 8px; font-size: 18px; margin-bottom: 12px; }
    .toolbar { margin-bottom: 8px; }
    #bili-editor { min-height: 220px; border: 1px solid #ccc; padding: 12px; white-space: pre-wrap; }
    #bili-editor img, #bili-preview-imgs img { max-width: 180px; display: block; margin: 8px 0; }
    .modal { margin-top: 12px; padding: 16px; border: 2px solid #00a1d6; background: #f4fbff; }
    .captcha-modal { border-color: #e67e22; background: #fff6ed; }
  </style>
</head>
<body>
  <input id="bili-title" type="text" maxlength="30" placeholder="请输入标题（建议30字以内）" />
  <div class="toolbar">
    <button id="bili-toolbar-img" type="button" aria-label="图片">图片</button>
    <span id="bili-char-counter">0 字</span>
  </div>
  ${initialFileInput}
  ${bodyEditorHtml}
  <div style="margin-top:12px;">
    <button id="bili-publish-btn" type="button">发布</button>
  </div>
  <div id="bili-modal-root"></div>

  <script>
    const SCENARIO = ${JSON.stringify(scenario || '')};
    const DYNAMIC_CHOOSER = ${JSON.stringify(dynamicFileChooser)};
    const IS_TEXTAREA = ${JSON.stringify(isTier3TextArea)};
    const titleEl = document.getElementById('bili-title');
    const toolbarImgBtn = document.getElementById('bili-toolbar-img');
    const editorEl = document.getElementById('bili-editor');
    const previewImgsEl = document.getElementById('bili-preview-imgs');
    const counterEl = document.getElementById('bili-char-counter');
    const publishBtn = document.getElementById('bili-publish-btn');
    const modalRoot = document.getElementById('bili-modal-root');

    function getBodyText() {
      return (IS_TEXTAREA ? editorEl.value : editorEl.innerText || '').trim();
    }

    function updateCounter() {
      counterEl.textContent = getBodyText().length + ' 字';
    }

    function computeImageOrder() {
      if (IS_TEXTAREA) return 'textarea-mode';
      const tokens = [];
      const walker = document.createTreeWalker(editorEl, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        if (node.nodeType === Node.ELEMENT_NODE && node.tagName === 'IMG') {
          tokens.push('IMG');
        } else if (node.nodeType === Node.TEXT_NODE && node.textContent && node.textContent.trim().length > 0) {
          tokens.push('TEXT');
        }
      }
      const firstImg = tokens.indexOf('IMG');
      const lastImg = tokens.lastIndexOf('IMG');
      const firstText = tokens.indexOf('TEXT');
      const lastText = tokens.lastIndexOf('TEXT');
      if (firstImg === -1) return 'no-images';
      if (firstText === -1) return 'images-only';
      if (lastImg < firstText) return 'images-before-text';
      if (lastText < firstImg) return 'text-before-images';
      return 'mixed';
    }

    function handleFiles(files) {
      const container = previewImgsEl || editorEl;
      for (const file of files || []) {
        const p = document.createElement('p');
        const img = document.createElement('img');
        img.src = URL.createObjectURL(file);
        img.alt = file.name;
        p.appendChild(img);
        container.appendChild(p);
      }
      updateCounter();
    }

    const existingInput = document.getElementById('bili-file-input');
    if (existingInput) {
      existingInput.addEventListener('change', () => handleFiles(existingInput.files));
    }

    toolbarImgBtn.addEventListener('click', () => {
      if (DYNAMIC_CHOOSER) {
        const tempInput = document.createElement('input');
        tempInput.type = 'file';
        tempInput.accept = 'image/png,image/jpeg,image/webp';
        tempInput.multiple = true;
        tempInput.addEventListener('change', () => handleFiles(tempInput.files));
        tempInput.click();
        return;
      }
      if (existingInput) {
        existingInput.click();
      }
    });

    editorEl.addEventListener('input', updateCounter);

    publishBtn.addEventListener('click', async () => {
      if (SCENARIO === 'captcha') {
        modalRoot.innerHTML = '<div id="bili-captcha-modal" class="modal captcha-modal" role="dialog"><h3>安全验证</h3><p>请完成行为验证码后继续</p></div>';
        return;
      }

      const payload = {
        title: titleEl.value,
        bodyText: getBodyText(),
        imageCount: document.querySelectorAll('img').length,
        imagePositionOrder: computeImageOrder()
      };

      await fetch('/bili/api/publish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });

      modalRoot.innerHTML = '<div id="bili-success-modal" class="modal" role="dialog"><p>你的专栏已提交成功</p><a href="/bili/cv10001">点击查看</a></div>';
    });
  </script>
</body>
</html>`;
}

function renderBiliLoginHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>登录 - bilibili</title></head>
<body>
  <main id="passport-login">
    <h1>登录 bilibili</h1>
    <p>请使用哔哩哔哩客户端扫码登录或密码登录</p>
  </main>
</body>
</html>`;
}

function renderXhsPublishHtml(scenario) {
  if (scenario === 'broken') {
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>发布异常</title></head>
<body><div id="xhs-broken">创作服务加载失败</div></body>
</html>`;
  }

  if (scenario === 'video-only') {
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>小红书视频投稿 (Mock)</title></head>
<body>
  <section id="xhs-video-only">
    <p>上传视频文件</p>
    <input id="xhs-video-input" type="file" accept="video/mp4,video/quicktime" />
  </section>
  <script>
    document.getElementById('xhs-video-input').addEventListener('change', () => {
      fetch('/xhs/api/event', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: 'video_input_used' })
      });
    });
  </script>
</body>
</html>`;
  }

  const isAuthModal = scenario === 'auth-modal';
  const isVideoFirstDynamic = scenario === 'video-first-dynamic';
  const isTier3TextArea = scenario === 'tier3-textarea';

  const authModalHtml = isAuthModal
    ? `<div id="xhs-login-modal" class="modal login-modal" role="dialog" style="position:fixed;inset:0;background:rgba(0,0,0,0.45);display:flex;align-items:center;justify-content:center;z-index:2000;">
         <div style="background:#fff;padding:24px;border-radius:8px;">
           <h3>登录小红书</h3>
           <p>会话已过期，请扫码登录或手机号登录</p>
         </div>
       </div>`
    : '';

  const initialImagePanelInput = isVideoFirstDynamic
    ? ''
    : '<input id="xhs-image-input" type="file" accept="image/png,image/jpeg,image/webp" multiple />';

  const bodyFieldHtml = isTier3TextArea
    ? '<textarea id="xhs-body" aria-label="填写正文" style="width:100%;min-height:160px;"></textarea>'
    : '<div id="xhs-body" contenteditable="true" role="textbox" aria-label="填写正文"></div>';

  const initialImageListHtml = isTier3TextArea
    ? '<img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" alt="cover" />'
    : '';

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>小红书创作服务平台 (Mock)</title>
  <style>
    body { font-family: sans-serif; padding: 16px; }
    .tabs { display: flex; gap: 12px; margin-bottom: 16px; }
    .creator-tab { padding: 8px 14px; cursor: pointer; }
    .creator-tab.active { font-weight: bold; border-bottom: 2px solid #ff2442; }
    #xhs-title { width: 100%; padding: 8px; font-size: 16px; margin: 12px 0; }
    #xhs-body { min-height: 180px; border: 1px solid #ccc; padding: 12px; white-space: pre-wrap; }
    #xhs-image-list { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 12px; }
    #xhs-image-list img { width: 96px; height: 96px; object-fit: cover; border: 1px solid #eee; }
    #xhs-tooltip {
      position: fixed;
      inset: 0;
      background: rgba(0,0,0,0.45);
      display: flex;
      align-items: center;
      justify-content: center;
      z-index: 1000;
    }
    .tooltip-card { background: #fff; padding: 20px; border-radius: 8px; }
    #xhs-tag-popup { border: 1px solid #ddd; background: #fff; padding: 6px; width: 220px; margin-top: 4px; }
    .captcha-modal { margin-top: 12px; padding: 16px; border: 2px solid #e67e22; background: #fff6ed; }
    #xhs-success-toast { margin-top: 12px; padding: 12px; background: #eefbf0; border: 1px solid #2ecc71; }
  </style>
</head>
<body>
  ${authModalHtml}
  <div class="tabs">
    <button id="xhs-tab-video" class="creator-tab active" type="button" role="tab" aria-selected="true">上传视频</button>
    <button id="xhs-tab-image" class="creator-tab" type="button" role="tab" aria-selected="false">上传图文</button>
  </div>

  <section id="xhs-video-panel" ${isTier3TextArea ? 'style="display:none"' : ''}>
    <p>上传视频文件</p>
    <input id="xhs-video-input" type="file" accept="video/mp4,video/quicktime" />
  </section>

  <section id="xhs-image-panel" style="display:none">
    <p>上传图文（支持 1-18 张图片）</p>
    ${initialImagePanelInput}
  </section>

  <section id="xhs-edit-panel" ${isTier3TextArea ? '' : 'style="display:none"'}>
    <div id="xhs-tooltip" role="dialog" aria-label="新功能引导" ${isTier3TextArea ? 'style="display:none"' : ''}>
      <div class="tooltip-card">
        <p>新功能引导：支持图文排版与标签推荐</p>
        <button id="xhs-tooltip-btn" type="button">我知道了</button>
      </div>
    </div>
    <div id="xhs-image-list">${initialImageListHtml}</div>
    <input id="xhs-title" type="text" maxlength="20" placeholder="填写标题会有更多赞哦" />
    ${bodyFieldHtml}
    <div id="xhs-tag-popup" role="listbox" style="display:none">
      <div class="tag-item" role="option">#效率提升</div>
      <div class="tag-item" role="option">#内容创作</div>
    </div>
    <div style="margin-top:12px;">
      <button id="xhs-publish-btn" type="button">发布</button>
    </div>
    <div id="xhs-feedback"></div>
  </section>

  <script>
    const SCENARIO = ${JSON.stringify(scenario || '')};
    const IS_DYNAMIC = ${JSON.stringify(isVideoFirstDynamic)};
    const IS_TEXTAREA = ${JSON.stringify(isTier3TextArea)};
    const tabVideo = document.getElementById('xhs-tab-video');
    const tabImage = document.getElementById('xhs-tab-image');
    const videoPanel = document.getElementById('xhs-video-panel');
    const imagePanel = document.getElementById('xhs-image-panel');
    const editPanel = document.getElementById('xhs-edit-panel');
    const videoInput = document.getElementById('xhs-video-input');
    const imageList = document.getElementById('xhs-image-list');
    const tooltipEl = document.getElementById('xhs-tooltip');
    const tooltipBtn = document.getElementById('xhs-tooltip-btn');
    const titleEl = document.getElementById('xhs-title');
    const bodyEl = document.getElementById('xhs-body');
    const tagPopup = document.getElementById('xhs-tag-popup');
    const publishBtn = document.getElementById('xhs-publish-btn');
    const feedbackEl = document.getElementById('xhs-feedback');

    function getBodyText() {
      return (IS_TEXTAREA ? bodyEl.value : bodyEl.innerText || '').trim();
    }

    function reportEvent(event) {
      return fetch('/xhs/api/event', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event })
      });
    }

    function wireImageInput(inputEl) {
      if (!inputEl) return;
      inputEl.addEventListener('change', () => {
        const files = Array.from(inputEl.files || []);
        if (files.length === 0) return;
        for (const file of files) {
          const img = document.createElement('img');
          img.src = URL.createObjectURL(file);
          img.alt = file.name;
          imageList.appendChild(img);
        }
        imagePanel.style.display = 'none';
        editPanel.style.display = 'block';
      });
    }

    videoInput.addEventListener('change', () => {
      reportEvent('video_input_used');
    });

    wireImageInput(document.getElementById('xhs-image-input'));

    tabImage.addEventListener('click', () => {
      tabVideo.classList.remove('active');
      tabVideo.setAttribute('aria-selected', 'false');
      tabImage.classList.add('active');
      tabImage.setAttribute('aria-selected', 'true');
      videoPanel.style.display = 'none';
      imagePanel.style.display = 'block';
      if (IS_DYNAMIC && !imagePanel.querySelector('input[type="file"]')) {
        const dynInput = document.createElement('input');
        dynInput.type = 'file';
        dynInput.className = 'upload-input';
        dynInput.accept = '.png,.jpg,.jpeg,.webp';
        dynInput.multiple = true;
        imagePanel.appendChild(dynInput);
        wireImageInput(dynInput);
      }
      reportEvent('tab_image');
    });

    tooltipBtn.addEventListener('click', () => {
      tooltipEl.style.display = 'none';
      reportEvent('tooltip_dismissed');
    });

    bodyEl.addEventListener('input', (e) => {
      const text = getBodyText();
      if ((e && e.data === '#') || text.endsWith('#')) {
        tagPopup.style.display = 'block';
        bodyEl.dataset.tagPopupTriggered = 'true';
        reportEvent('tag_popup');
      }
    });

    bodyEl.addEventListener('keydown', (e) => {
      if (tagPopup.style.display !== 'none' && (e.key === ' ' || e.key === 'Enter' || e.key === 'Escape')) {
        tagPopup.style.display = 'none';
      }
    });

    publishBtn.addEventListener('click', async () => {
      if (SCENARIO === 'captcha') {
        feedbackEl.innerHTML = '<div id="xhs-captcha-modal" class="captcha-modal" role="dialog"><h3>安全验证</h3><p>请完成人机滑块验证</p></div>';
        return;
      }

      await fetch('/xhs/api/publish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: titleEl.value,
          bodyText: getBodyText(),
          imageCount: imageList.querySelectorAll('img').length
        })
      });

      const currentUrl = new URL(window.location.href);
      currentUrl.searchParams.set('published', 'true');
      history.replaceState(null, '', currentUrl.pathname + currentUrl.search);
      feedbackEl.innerHTML = '<div id="xhs-success-toast">发布成功</div>';
    });
  </script>
</body>
</html>`;
}

function renderXhsLoginHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>登录 - 小红书创作服务平台</title></head>
<body>
  <main id="xhs-login">
    <h1>登录小红书创作服务平台</h1>
    <p>请使用小红书 App 扫码登录或手机号登录</p>
  </main>
</body>
</html>`;
}

export async function startMockSitesServer() {
  let state = createInitialState();

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = reqUrl.pathname;
    const scenario = reqUrl.searchParams.get('scenario') || '';

    if (req.method === 'GET' && pathname === '/bili/new-edit') {
      if (scenario === 'auth') {
        res.writeHead(302, { Location: '/bili/passport-login' });
        res.end();
        return;
      }
      if (scenario === 'no-iframe-filechooser' || scenario === 'tier3-textarea') {
        state.bili.visited = true;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(renderBiliEditorHtml(scenario));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderBiliShellHtml(reqUrl.search, scenario));
      return;
    }

    if (req.method === 'GET' && pathname === '/bili/york/read-editor') {
      state.bili.visited = true;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderBiliEditorHtml(scenario));
      return;
    }

    if (req.method === 'GET' && pathname === '/bili/passport-login') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderBiliLoginHtml());
      return;
    }

    if (req.method === 'POST' && pathname === '/bili/api/publish') {
      const body = await readJsonBody(req);
      state.bili.publishClicked = true;
      state.bili.lastTitle = String(body.title ?? '');
      state.bili.lastBodyText = String(body.bodyText ?? '');
      state.bili.lastImageCount = Number(body.imageCount ?? 0);
      state.bili.imagePositionOrder = body.imagePositionOrder ?? null;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === 'GET' && pathname === '/xhs/publish') {
      if (scenario === 'auth') {
        res.writeHead(302, { Location: '/xhs/login' });
        res.end();
        return;
      }
      state.xhs.visited = true;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderXhsPublishHtml(scenario));
      return;
    }

    if (req.method === 'GET' && pathname === '/xhs/login') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderXhsLoginHtml());
      return;
    }

    if (req.method === 'POST' && pathname === '/xhs/api/event') {
      const body = await readJsonBody(req);
      if (body.event === 'tab_image') state.xhs.tabSwitchedToImage = true;
      if (body.event === 'tooltip_dismissed') state.xhs.tooltipDismissed = true;
      if (body.event === 'tag_popup') state.xhs.tagPopupTriggered = true;
      if (body.event === 'video_input_used') state.xhs.videoInputUsed = true;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === 'POST' && pathname === '/xhs/api/publish') {
      const body = await readJsonBody(req);
      state.xhs.publishClicked = true;
      state.xhs.lastTitle = String(body.title ?? '');
      state.xhs.lastBodyText = String(body.bodyText ?? '');
      state.xhs.lastImageCount = Number(body.imageCount ?? 0);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    server,
    baseUrl,
    biliUrl: `${baseUrl}/bili/new-edit`,
    xhsUrl: `${baseUrl}/xhs/publish`,
    getState: () => structuredClone(state),
    resetState: () => {
      state = createInitialState();
    },
    close: () =>
      new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      })
  };
}
