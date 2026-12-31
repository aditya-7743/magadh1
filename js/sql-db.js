// Separate IndexedDB scopes prevent old Firebase records or outboxes from entering SQL.
(() => {
  if (!LMS.SQL_CONFIG?.enabled) return;
  const db = LMS.DB, lists = ['students', 'payments', 'halls', 'shifts', 'activityLog', 'expenses', 'pendingWork'];
  const collectionNames = { students: 'students', payments: 'payments', halls: 'halls', shifts: 'shifts',
    activityLog: 'activity history', expenses: 'expenses', pendingWork: 'pending work' };
  const datasetName = /^[a-z][a-z0-9_]{0,62}$/;
  const offlineErrors = new Set(['LIBRARY_NETWORK_ERROR', 'LIBRARY_SYNC_TIMEOUT', 'auth/network-request-failed']);
  const cacheHint = uid => 'lms_last_library_dataset:' + uid;

  // Look up saved data separately so a failed connection cannot change the active save scope.
  db.readOfflineLibrary = async function(user) {
    const dataset = localStorage.getItem(cacheHint(user.uid));
    if (!datasetName.test(dataset || '')) return null;
    const scope = 'sql:' + user.uid + ':' + dataset;
    const saved = await LMS.Store.readScope(scope);
    const session = saved.session;
    if (this.auth?.currentUser?.uid !== user.uid || !saved._sqlInitialized || !session?.loggedIn ||
        session.method !== 'google' || session.scope !== scope || !(session.expiresAt > Date.now())) return null;
    const students = [], payments = [];
    for (const [key, value] of Object.entries(saved)) {
      if (!value?.id || value._deleted) continue;
      if (key.startsWith('students/')) students.push(value);
      if (key.startsWith('payments/')) payments.push(value);
    }
    return { uid: user.uid, expiresAt: session.expiresAt, students, payments };
  };
  const originalStage = db.stage.bind(db), originalOpenScope = db.openScope.bind(db), originalSignIn = db.signInWithGoogle.bind(db);
  const loadSyncPage = async (path, query) => {
    const controller = new AbortController();
    let timer;
    try {
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => {
          const error = new Error('The library server took too long to respond. Try the connection again.');
          error.code = 'LIBRARY_SYNC_TIMEOUT';
          reject(error);
          controller.abort();
        }, 30000);
      });
      return await Promise.race([deadline, LMS.SqlApi.request(path, { query, signal: controller.signal })]);
    } finally { clearTimeout(timer); }
  };
  const reportConnectionStep = message => {
    if (!db.switching) return;
    db.connectionStep = message;
    db.notify('status');
  };
  let poll, pulling = false;
  db.sqlMode = true;
  db.sqlAuthorized = false;
  const originalStatus = db.status.bind(db);
  db.status = function() {
    const status = originalStatus();
    const issues = this.localLoad('offline_queue', []).filter(item => item.syncIssue).length;
    return { ...status, issues, refreshing: this.refreshing, saveError: status.error,
      error: status.error || (issues ? `${issues} save(s) need attention.` : '') };
  };
  db.signInWithGoogle = async function() {
    const user = await originalSignIn();
    if (user && !this.sqlAuthorized) throw new Error(this.error || 'Could not connect to the library after Google sign-in.');
    return user;
  };
  db.recoverReceipts = async () => {}; // Archived receipts are preserved and combined by the billing engine.
  db.stage = function(key, value, cloud = true, options) {
    if (key === 'owner') cloud = false; // Local convenience settings never grant API access.
    if (cloud && (lists.includes(key) || ['settings','attendance'].includes(key)) && !this.sqlAuthorized) throw new Error('Connect with the library Google account before editing.');
    if (key === 'settings' && cloud && value && JSON.stringify(value) !== JSON.stringify(this.localLoad(key))) value = { ...value, _rev: crypto.randomUUID() };
    return originalStage(key, value, cloud, options);
  };
  db.boot = async function() {
    await originalOpenScope('sql:signed-out');
    this.init();
    const restoreConnection = () => {
      if (!this.sqlAuthorized && this.auth?.currentUser && !this.switching) {
        this.authReady = (this.authReady || Promise.resolve()).then(() => {
          if (!this.sqlAuthorized && this.auth?.currentUser) return this.changeUser(this.auth.currentUser);
        }).catch(error => this.fail(error));
        return this.authReady;
      }
      if (this.sqlAuthorized && !this.connected) return this.refreshLibrary();
      return this.processOfflineQueue();
    };
    this.restoreConnection = restoreConnection;
    window.addEventListener('online', () => { this.isOnline = true; restoreConnection(); });
    window.addEventListener('focus', restoreConnection);
    window.addEventListener('offline', () => { this.isOnline = false; this.connected = false; this.notify('status'); });
    this.channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('lms-sql-records');
    if (this.channel) this.channel.onmessage = async event => {
      if (event.data.scope !== this.scope || this.pending.length || this.switching || this.processing || pulling) return;
      await originalOpenScope(this.scope);
      this.processOfflineQueue();
    };
    await this.initialAuth;
  };
  db.changeUser = async function(user) {
    clearInterval(poll);
    await this.flush();
    this.switching = true;
    this.userId = user?.uid || null; this.connected = false; this.authResolved = true; this.sqlAuthorized = false;
    this.connectionStep = '';
    this.offlineLibrary = null;
    this.refreshing = false;
    this.resumeSavesAfterRefresh = false;
    this.connectionErrorCode = null;
    const cacheAttempt = Symbol();
    this.cacheAttempt = cacheAttempt;
    const showSavedLibrary = () => {
      if (!user) return;
      this.readOfflineLibrary(user).then(snapshot => {
        if (this.cacheAttempt !== cacheAttempt || this.sqlAuthorized || !snapshot) return;
        this.offlineLibrary = snapshot;
        this.notify('status');
      }).catch(() => {});
    };
    try {
      if (user) {
        reportConnectionStep('Verifying your library account…');
        showSavedLibrary();
        let session;
        try { session = await loadSyncPage('session'); }
        catch (error) {
          if (error.code !== 'LIBRARY_NETWORK_ERROR' || !navigator.onLine || this.auth?.currentUser?.uid !== user.uid) throw error;
          await new Promise(resolve => setTimeout(resolve, 1000));
          if (this.auth?.currentUser?.uid !== user.uid) throw error;
          session = await loadSyncPage('session');
        }
        if (this.auth?.currentUser?.uid !== user.uid) throw new Error('Library account changed. Please try again.');
        if (!datasetName.test(session.dataset || '')) throw new Error('Library is being updated. Try again in a moment.');
        this.cacheAttempt = null;
        this.offlineLibrary = null;
        this.sqlDataset = session.dataset;
        try { localStorage.setItem(cacheHint(user.uid), session.dataset); } catch {}
        reportConnectionStep('Opening this browser’s saved library data…');
        await originalOpenScope('sql:' + user.uid + ':' + session.dataset);
        if (!this.localLoad('_sqlInitialized', false)) await this.syncCloudToLocal({ catchUp: false });
        if (this.auth?.currentUser?.uid !== user.uid || !this.localLoad('_sqlInitialized', false)) throw new Error('Library account changed before it could open. Please try again.');
        this.sqlAuthorized = true;
        this.resumeSavesAfterRefresh = true;
        this.error = '';
        poll = setInterval(() => { if (document.visibilityState === 'visible' && navigator.onLine) this.refreshLibrary(); }, 60000);
      } else { this.sqlDataset = null; await originalOpenScope('sql:signed-out'); }
    } catch (error) {
      this.connectionErrorCode = error.code;
      this.fail(error);
      if (offlineErrors.has(error.code)) { this.cacheAttempt = cacheAttempt; showSavedLibrary(); }
      else { this.cacheAttempt = null; this.offlineLibrary = null; }
      // Temporary network/sync failures must not erase the fixed seven-day login.
      if (['INVALID_SESSION', 'ADMIN_ACCESS_REQUIRED', 'SIGN_IN_REQUIRED'].includes(error.code)) LMS.Auth?.endSession();
      throw error;
    }
    finally { this.switching = false; this.notify('scope'); this.notify('auth'); }
    if (user) this.refreshLibrary();
  };
  db.refreshLibrary = async function() {
    if (!this.sqlAuthorized || !navigator.onLine || this.switching || this.refreshing || pulling || this.processing) return;
    const scope = this.scope, uid = this.userId;
    const stillCurrent = () => this.scope === scope && this.auth?.currentUser?.uid === uid && !this.switching;
    this.refreshing = true;
    this.notify('status');
    try {
      await this.pullSqlChanges();
      if (!stillCurrent() || !this.sqlAuthorized) return;
      this.resumeSavesAfterRefresh = false;
      await this.processOfflineQueue();
    } catch (error) {
      if (!stillCurrent()) return;
      this.connected = false;
      this.fail(error);
    } finally {
      if (stillCurrent()) { this.refreshing = false; this.notify('status'); }
    }
  };
  db.listen = function(key, callback) {
    callback(this.localLoad(key));
    return this.subscribe(changed => { if (changed === key || changed === 'scope') callback(this.localLoad(key)); });
  };
  db.syncCloudToLocal = async function({ catchUp = true } = {}) {
    if (!this.userId || pulling) return false;
    pulling = true;
    const scope = this.scope;
    try {
      reportConnectionStep('Loading library settings…');
      const bootstrap = await loadSyncPage('bootstrap');
      for (const [key, value] of Object.entries(bootstrap.documents)) if (value !== null) await this.acceptRemote(key, value, scope);
      // Bounded requests omit media; photos are fetched only when displayed.
      for (const key of lists) {
        const records = []; let after = null;
        do {
          reportConnectionStep(`Loading ${collectionNames[key]}${records.length ? ` (${records.length} loaded)` : ''}…`);
          const page = await loadSyncPage('records/' + key, { after, limit: 100 });
          records.push(...page.items); after = page.next;
        } while (after && scope === this.scope);
        if (scope !== this.scope) return false;
        await this.acceptRemote(key, records, scope);
      }
      const attendance = {}; let cursor = null, attendanceLoaded = 0;
      do {
        reportConnectionStep(`Loading attendance${attendanceLoaded ? ` (${attendanceLoaded} entries loaded)` : ''}…`);
        const page = await loadSyncPage('attendance-records', cursor || {});
        for (const cell of page.items) (attendance[cell.day] ||= {})[cell.student] = cell.value;
        attendanceLoaded += page.items.length;
        cursor = page.next;
      } while (cursor && scope === this.scope);
      await this.acceptRemote('attendance', attendance, scope);
      if (scope === this.scope) { this.stage('_sqlWatermark', bootstrap.watermark, false); this.stage('_sqlInitialized', true, false); await this.flush(); }
    } finally { pulling = false; }
    if (catchUp) await this.pullSqlChanges();
    return true;
  };
  db.pullSqlChanges = async function() {
    if (!this.userId || pulling || this.processing) return;
    pulling = true; const scope = this.scope, uid = this.userId;
    try {
      let page;
      do {
        reportConnectionStep('Checking for recent changes…');
        const since = this.localLoad('_sqlWatermark', '0');
        page = await loadSyncPage('changes', { since });
        if (scope !== this.scope || this.auth?.currentUser?.uid !== uid || this.switching) return;
        if (page.hasMore && page.next === since) throw new Error('The library server could not continue updating recent changes. Try again.');
        const grouped = new Map();
        for (const change of page.items) {
          if (!grouped.has(change.key)) grouped.set(change.key, structuredClone(this.localLoad(change.key, change.key === 'attendance' ? {} : [])));
          let current = grouped.get(change.key);
          if (lists.includes(change.key)) {
            const index = current.findIndex(item => item.id === change.id);
            if (index >= 0) current.splice(index, 1);
            current.push(change.value);
          } else if (change.key === 'attendance') {
            const slash = change.id.indexOf('/'), day = change.id.slice(0, slash), id = change.id.slice(slash + 1);
            const cells = current[day] ||= {};
            if (change.value === null) delete cells[id]; else cells[id] = change.value;
          } else grouped.set(change.key, change.value);
        }
        for (const [key, value] of grouped) {
          if (scope !== this.scope || this.auth?.currentUser?.uid !== uid || this.switching) return;
          await this.acceptRemote(key, value, scope);
        }
        if (scope !== this.scope || this.auth?.currentUser?.uid !== uid || this.switching) return;
        this.stage('_sqlWatermark', page.next, false); await this.flush();
      } while (page.hasMore === true || page.hasMore === undefined && page.items.length === 200);
      this.connected = true;
    } catch (error) {
      if (scope === this.scope && offlineErrors.has(error.code)) this.connected = false;
      throw error;
    } finally { pulling = false; this.notify('status'); }
  };
  db.processOfflineQueue = async function({ retryIssueId } = {}) {
    if (!this.sqlAuthorized || !this.userId || this.auth?.currentUser?.uid !== this.userId || !navigator.onLine ||
        this.processing || this.switching || pulling || this.resumeSavesAfterRefresh) return false;
    this.processing = true;
    const scope = this.scope;
    let queueChanged = false;
    try {
      return await LMS.SyncQueue.withLock(scope, async () => {
      await this.writing;
      if (scope !== this.scope) return false;
      this.cache.offline_queue = (await LMS.Store.readScope(scope)).offline_queue || [];
      if (retryIssueId) this.cache.offline_queue = await LMS.Store.commit(scope, [], queue => queue.map(item => {
        if (item.id !== retryIssueId || item.syncIssue?.code !== 'ACCOUNTS_SIGN_IN_REQUIRED') return item;
        const copy = { ...item };
        delete copy.syncIssue;
        return copy;
      }));
      while (scope === this.scope && this.auth?.currentUser?.uid === this.userId && !this.switching) {
        const operation = LMS.SyncQueue.plan(this.localLoad('offline_queue', [])).find(item => item.ready)?.operation;
        if (!operation) break;
        let result;
        try {
          result = await LMS.SqlApi.operation({ id: operation.id, changes: operation.changes, force: operation.force === true });
        } catch (error) {
          if (!LMS.SyncQueue.isRecordError(error)) throw error;
          const syncIssue = { code: error.code, message: error.message, details: error.details || {}, at: new Date().toISOString() };
          const remaining = await LMS.Store.commit(scope, [], queue => queue.map(item => item.id === operation.id ? { ...item, syncIssue } : item));
          if (scope !== this.scope) return false;
          this.cache.offline_queue = remaining;
          queueChanged = true;
          this.notify('status');
          continue;
        }
        const remaining = await LMS.Store.commit(scope, [], queue => queue.filter(item => item.id !== operation.id));
        queueChanged = true;
        if (scope === this.scope) {
          this.cache.offline_queue = remaining;
          // Apply authoritative retention tombstones after removing this operation;
          // later pending edits still win through acceptRemote's normal merge.
          for (const change of result.applied || []) {
            if (change.key === 'activityLog' && change.value?._deleted) {
              await this.acceptRemote('activityLog', this.localLoad('activityLog', []).filter(log => log.id !== change.id), scope);
            } else if (change.key === 'attendance' && change.value === null) {
              const next = structuredClone(this.localLoad('attendance', {}));
              const [day, id] = change.id.split('/');
              if (next[day]) delete next[day][id];
              await this.acceptRemote('attendance', next, scope);
            }
          }
        }
      }
      this.paymentSyncIssue = null;
      this.error = '';
      if (queueChanged) this.connected = true;
      return this.localLoad('offline_queue', []).length === 0;
      });
    } catch (error) {
      if (scope === this.scope && offlineErrors.has(error.code)) this.connected = false;
      this.fail(error);
      return false;
    }
    finally { this.processing = false; if (queueChanged) this.channel?.postMessage({ scope }); this.notify('status'); }
  };
  db.syncLocalToCloud = async function() {
    await this.flush();
    const saved = await this.processOfflineQueue();
    if (this.localLoad('offline_queue', []).length) throw new Error(this.error || 'Pending changes have not reached SQL yet.');
    return saved;
  };
  // A full restore must be a single server transaction; never queue a partly applied import.
  db.restoreCollections = async function() {
    throw new Error('SQL restore requires a protected server import. No records were changed. Your JSON backup is still safe.');
  };
  db.completeSqlBackup = async function() {
    await this.syncLocalToCloud();
    return LMS.SqlApi.backup();
  };
  db.prepareSqlBackup = async function() {
    const { scope, sqlDataset } = this;
    const uid = this.auth?.currentUser?.uid;
    const verifyScope = () => {
      if (!uid || !sqlDataset || this.auth?.currentUser?.uid !== uid || this.scope !== scope ||
          this.sqlDataset !== sqlDataset || !this.sqlAuthorized || this.switching) {
        throw new Error('Sign in to the same library account and try the backup again.');
      }
    };
    verifyScope();
    let pendingExcluded = false, timer;
    try {
      // Give independent saves a chance to finish. A blocked save or a slow sync
      // must not prevent export of the server snapshot or cancel its pending edits.
      const finished = await Promise.race([this.syncLocalToCloud(), new Promise(resolve => {
        timer = setTimeout(() => resolve(null), 8000);
      })]);
      pendingExcluded = finished === null || !finished && (this.processing || this.pending.length > 0 || !!this.error);
    } catch {
      pendingExcluded = true;
    } finally { clearTimeout(timer); }
    verifyScope();
    const hasPending = () => this.pending.length > 0 || this.localLoad('offline_queue', []).length > 0;
    pendingExcluded ||= hasPending();
    const data = await LMS.SqlApi.backup();
    verifyScope();
    pendingExcluded ||= hasPending();
    const tag = pendingExcluded ? 'saved_data_only' : 'backup';
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    return { data, pendingExcluded, name: `library_sql_${tag}_${timestamp}_${crypto.randomUUID()}.json` };
  };
  LMS.sqlBackupDownload = ({ data, name }) => ({ name,
    url: URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })) });
  LMS.startBackupDownload = ({ url, name }) => {
    const link = document.createElement('a');
    link.href = url; link.download = name;
    document.body.appendChild(link); link.click(); link.remove();
  };
  db.exportBackup = async function() {
    const backup = await this.prepareSqlBackup();
    const file = LMS.sqlBackupDownload(backup);
    try { LMS.startBackupDownload(file); }
    finally { setTimeout(() => URL.revokeObjectURL(file.url), 60000); }
    return { pendingExcluded: backup.pendingExcluded };
  };
})();
