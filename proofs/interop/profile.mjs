// On macOS, Playwright WebKit can put OPFS outside its user data directory even
// when IndexedDB is private to that directory. Keep both under the disposable tree.
export function launchProfile(engine, directory) {
  const options = { serviceWorkers: 'block' };
  if (process.platform === 'darwin' && engine.name() === 'webkit') {
    options.env = { ...process.env, CFFIXED_USER_HOME: directory };
  }
  return engine.launchPersistentContext(directory, options);
}
