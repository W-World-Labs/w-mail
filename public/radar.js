// The exact owning SDK provides capture, sanitization, transport and heartbeat.
(async () => {
  const config = document.currentScript?.dataset;
  const root = document.documentElement;
  const degraded = () => { root.dataset.radarStatus = 'degraded'; };
  if (!config) { degraded(); return; }
  root.dataset.radarStatus = 'initializing';
  let timer;
  try {
    await new Promise((resolve, reject) => {
      const sdk = document.createElement('script');
      sdk.src = '/vendor/radar-sdk.js';
      sdk.referrerPolicy = 'no-referrer';
      Object.assign(sdk.dataset, config);
      sdk.onload = resolve; sdk.onerror = reject;
      timer = setTimeout(() => reject(new Error('radar_sdk_timeout')), 12000);
      document.head.appendChild(sdk);
    }).finally(() => clearTimeout(timer));
    if (!window.Radar?.setBeforeSend || !window.Radar?.heartbeat || !window.Radar?.ready) { degraded(); return; }
    await window.Radar.ready;
    const reflect = () => {
      const status = window.Radar.getStatus().status;
      root.dataset.radarStatus = status === 'active' ? 'enabled' : status === 'disabled' ? 'disabled' : 'degraded';
    };
    setInterval(reflect, 1000);
    window.Radar.heartbeat();
    if (await window.Radar.flush() !== true) { degraded(); return; }
    reflect();
  } catch { degraded(); }
})();
