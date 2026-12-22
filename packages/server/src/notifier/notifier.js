// Orqestria notifier applet (JavaScript for Automation): posts every queued notice, then quits.
ObjC.import('Foundation');

function run() {
  const app = Application.currentApplication();
  app.includeStandardAdditions = true;
  const appPath = $.NSBundle.mainBundle.bundlePath.js;
  const queue = appPath.replace(/\/[^/]+$/, '') + '/queue';
  const fm = $.NSFileManager.defaultManager;
  const listed = fm.contentsOfDirectoryAtPathError(queue, null);
  const names = listed.isNil() ? [] : ObjC.deepUnwrap(listed);
  let posted = 0;
  for (const name of names.sort()) {
    if (!name.endsWith('.json')) continue;
    const path = queue + '/' + name;
    const text = $.NSString.stringWithContentsOfFileEncodingError(path, $.NSUTF8StringEncoding, null);
    fm.removeItemAtPathError(path, null);
    if (text.isNil()) continue;
    try {
      const notice = JSON.parse(text.js);
      const options = { withTitle: String(notice.title || 'Orqestria') };
      if (notice.subtitle) options.subtitle = String(notice.subtitle);
      app.displayNotification(String(notice.body || ''), options);
      posted += 1;
    } catch (error) {
      // A notice that does not parse is dropped.
    }
  }
  // Give the Notification Center a moment before the applet quits.
  if (posted) delay(1);
}
