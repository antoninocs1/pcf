/* ========================================================
   PCF - pwa.js — Registro do Service Worker e botão "Instalar"
   ======================================================== */
window.PCF = window.PCF || {};

PCF.PWA = (() => {
  let deferredPrompt = null;
  const listeners = new Set();

  const isStandalone = () =>
    window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  const isIOS = () =>
    /iphone|ipad|ipod/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isAndroid = () => /android/i.test(navigator.userAgent);
  const appUrl = () => location.origin + location.pathname;

  const notify = () => listeners.forEach(fn => { try { fn(); } catch (_) {} });

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    notify();
  });

  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    notify();
  });

  if ('serviceWorker' in navigator && window.isSecureContext) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js').catch(err => console.warn('[PCF] Service Worker:', err.message));
    });
  }

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(appUrl());
      return true;
    } catch (_) {
      /* Navegadores embutidos (WhatsApp, Instagram...) podem bloquear a API acima. */
      const campo = document.createElement('textarea');
      campo.value = appUrl();
      campo.style.cssText = 'position:fixed;opacity:0';
      document.body.appendChild(campo);
      campo.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch (_) {}
      campo.remove();
      return ok;
    }
  };

  const showInstructions = () => {
    const android = isAndroid();
    /* Android: abre este mesmo endereço no Chrome, saindo da janela de dentro de outro app. */
    const chromeUrl = `intent://${appUrl().replace(/^https?:\/\//, '')}#Intent;scheme=${location.protocol.slice(0, -1)};package=com.android.chrome;end`;
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    const steps = isIOS()
      ? `<ol class="pwa-steps">
           <li>Toque no botão <strong>Compartilhar</strong> <span aria-hidden="true">⎋</span> do Safari.</li>
           <li>Escolha <strong>Adicionar à Tela de Início</strong>.</li>
           <li>Confirme em <strong>Adicionar</strong>.</li>
         </ol>`
      : android
      ? `<ol class="pwa-steps">
           <li>Toque em <strong>Abrir no Chrome</strong>, aqui embaixo.</li>
           <li>No Chrome, toque de novo em <strong>Instalar</strong> ou no menu <strong>⋮</strong> → <strong>Adicionar à tela inicial</strong>.</li>
           <li>Confirme em <strong>Instalar</strong>.</li>
         </ol>
         <p class="text-muted">Se há um ✕ no canto de cima, o PCF está aberto dentro de outro app (WhatsApp, por exemplo), e ali o Android não deixa instalar. Se o botão não funcionar, copie o link e cole no Chrome.</p>`
      : `<ol class="pwa-steps">
           <li>Abra o menu do navegador (<strong>⋮</strong> ou <strong>…</strong>).</li>
           <li>Escolha <strong>Instalar aplicativo</strong> ou <strong>Adicionar à tela inicial</strong>.</li>
           <li>Confirme a instalação.</li>
         </ol>
         <p class="text-muted">Se a opção não aparecer, use o Chrome, Edge ou Samsung Internet com o site aberto em HTTPS.</p>`;
    overlay.innerHTML = `
      <div class="modal pwa-modal">
        <h3>📲 Instalar o PCF</h3>
        <p>Instale o PCF para abri-lo como um aplicativo, direto da tela inicial.</p>
        ${steps}
        <div class="modal-actions">
          ${android ? `
          <a class="btn btn-primary" id="pwa-chrome" href="${chromeUrl}">Abrir no Chrome</a>
          <button type="button" class="btn btn-outline" id="pwa-copiar">Copiar o link</button>` : ''}
          <button type="button" class="btn ${android ? 'btn-outline' : 'btn-primary'}" id="pwa-ok">Entendi</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);
    const close = () => overlay.remove();
    overlay.querySelector('#pwa-ok').onclick = close;
    const copiar = overlay.querySelector('#pwa-copiar');
    if (copiar) copiar.onclick = async () => {
      copiar.textContent = (await copyLink()) ? 'Link copiado' : 'Não foi possível copiar';
    };
    overlay.onclick = (e) => { if (e.target === overlay) close(); };
  };

  const install = async () => {
    if (deferredPrompt) {
      const prompt = deferredPrompt;
      deferredPrompt = null;
      prompt.prompt();
      try { await prompt.userChoice; } catch (_) {}
      notify();
      return;
    }
    showInstructions();
  };

  /* Liga um botão: fica oculto quando o app já está rodando instalado. */
  const bindInstallButton = (btn) => {
    if (!btn) return;
    const sync = () => {
      if (!document.body.contains(btn)) { listeners.delete(sync); return; }
      btn.hidden = isStandalone() || location.protocol === 'file:';
    };
    listeners.add(sync);
    btn.onclick = install;
    sync();
  };

  return { install, bindInstallButton, isStandalone, canPrompt: () => !!deferredPrompt };
})();
