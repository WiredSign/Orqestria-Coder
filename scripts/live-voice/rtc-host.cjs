// Isolated RTC host: microphone is off unless explicitly selected by the terminal client.
const { app, BrowserWindow, session } = require('electron');
const { pathToFileURL } = require('node:url');
const { join } = require('node:path');
const { allowMicrophone } = require('./media-permission.cjs');
const ownUrl = pathToFileURL(join(__dirname, 'rtc-host.html')).href;
const enabled = process.env.ORQESTRIA_LIVE_POC === '1' && process.argv.includes('--microphone');
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false, contextIsolation: true, nodeIntegration: false, sandbox: true } });
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => callback(
    contents === win.webContents && allowMicrophone({enabled, ownUrl, permission,
      url: details.requestingUrl, mainFrame: details.isMainFrame, mediaTypes: details.mediaTypes})
  ));
  session.defaultSession.setPermissionCheckHandler((contents, permission, _origin, details) =>
    contents === win.webContents && allowMicrophone({enabled, ownUrl, permission,
      url: details.requestingUrl, mainFrame: details.isMainFrame, mediaTypes: [details.mediaType]})
  );
  win.webContents.setWindowOpenHandler(() => ({action:'deny'}));
  win.webContents.on('will-navigate', (event, url) => { if (url !== ownUrl) event.preventDefault(); });
  await win.loadURL(ownUrl);
});
app.on('window-all-closed', () => app.quit());
