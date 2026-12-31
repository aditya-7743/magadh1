// SQL credentials remain on the server. This client sends only the current user's ID token.
window.LMS = window.LMS || {};
LMS.SQL_CONFIG = Object.freeze({
  apiUrl: 'https://br-withered-darkness-b3foj3dn-libraryapi.compute.c-4.ap-southeast-1.aws.neon.tech',
  enabled: true,
  mode: 'sql'
});
LMS.SqlApi = {
  async request(path, { query = {}, signal, method = 'GET', body, accountsIdentity } = {}) {
    const user = LMS.DB.auth?.currentUser;
    if (!user) throw new Error('Sign in with the library admin Google account.');
    const url = new URL('/api/' + path, LMS.SQL_CONFIG.apiUrl);
    for (const [key, value] of Object.entries(query)) if (value !== null && value !== undefined && value !== '') url.searchParams.set(key, String(value));
    const send = async refresh => {
      const headers = { Authorization: 'Bearer ' + await user.getIdToken(refresh),
        ...(['session', 'backup'].includes(path) ? {} : await LMS.AccountAccess?.headers() || {}),
        ...(accountsIdentity ? { 'X-Accounts-Identity': accountsIdentity } : {}),
        ...(path === 'session' || !LMS.DB.sqlDataset ? {} : { 'X-Library-Dataset': LMS.DB.sqlDataset }),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) };
      const requestBody = body === undefined ? undefined : JSON.stringify(body);
      return fetch(url, {
        method, signal, cache: 'no-store', credentials: 'omit',
        headers, body: requestBody
      }).catch(cause => {
        if (signal?.aborted || !(cause instanceof TypeError)) throw cause;
        const error = new Error(navigator.onLine
          ? 'This browser could not reach the library server. Try Wi-Fi or mobile data, then retry.'
          : 'This device is offline. Connect to the internet and try again.', { cause });
        error.code = 'LIBRARY_NETWORK_ERROR';
        throw error;
      });
    };
    let response = await send(false);
    if (response.status === 401) response = await send(true);
    let result;
    try {
      result = await response.json();
    } catch (cause) {
      if (!(cause instanceof SyntaxError)) throw cause;
      throw new Error(`The library server returned an unexpected response (HTTP ${response.status}). Try again shortly.`, { cause });
    }
    if (!response.ok) {
      const messages = {
        INVALID_PAYMENT: 'This payment was rejected: check the amount, discount and stored date in Review & correct. Nothing has been discarded.',
        INVALID_STUDENT: 'The student needs a name, a unique roll number and a positive monthly fee.',
        STUDENT_NOT_FOUND: 'The student linked to this payment or attendance is missing from SQL. Review the student reference; other independent saves continue.',
        INVALID_ATTENDANCE: 'The attendance date, student reference or status is invalid. Review this entry.',
        PHOTO_CHANGED: 'A referenced photo is no longer available in SQL. Review this record before replacing its photo.',
        OPERATION_TOO_LARGE: 'This save exceeds the server size limit. Its records are retained for review; other independent saves continue.',
        INVALID_RETENTION: 'History limits must be whole numbers between 1 and 3650 days.',
        CASH_PERIOD_CHANGED: 'The start date changed on another device. Reload this setting before saving.',
        CASH_BEFORE_START: 'Choose a date on or after the Counter & Purse start date shown in Settings.',
        CASH_SETUP_REQUIRED: 'Counter & Purse needs its database upgrade. Your existing data is unchanged.',
        CASH_INVALID_AMOUNT: 'Enter a positive amount with no more than two decimal places.',
        CASH_INVALID_DATE: 'Choose a valid date up to today.',
        CASH_INVALID_MONTH: 'Choose a valid salary month from the staff start month through this month.',
        CASH_DESCRIPTION_REQUIRED: 'Enter a short description explaining this entry.',
        CASH_INSUFFICIENT: 'Not enough recorded cash in this source. Refresh balances, or reconcile old cash in Accounts.',
        CASH_CATEGORY_REQUIRED: 'Select an active category. Categories are managed in Accounts.',
        CASH_RESERVED_CATEGORY: 'Salary is already available. Manage its staff names and rates in the staff section.',
        CASH_STAFF_REQUIRED: 'Select an active staff member from the Accounts staff list.',
        CASH_SALARY_OVERPAYMENT: 'This payment exceeds the remaining salary for this month. Refresh and check the balance.',
        CASH_STAFF_START_FIXED: 'An existing staff start month cannot be changed. Update the salary effective month instead.',
        CASH_ENTRY_CHANGED: 'This entry has already changed. Refresh the ledger.',
        CASH_USE_LEDGER: 'Manage this expense in Counter & Purse. Void and re-enter it to preserve the audit history.',
        CASH_INVALID_ACTION: 'Choose a valid counter action.', CASH_INVALID_MOVEMENT: 'Choose a valid cash source and destination.',
        SIGN_IN_REQUIRED: 'Sign in with Google.', INVALID_SESSION: 'Please sign in again.',
        ADMIN_ACCESS_REQUIRED: 'This Google account does not have library access.',
        ACCOUNTS_SIGN_IN_REQUIRED: 'Accounts is locked. Verify your Accounts email again.',
        ACCOUNTS_VERIFY_AGAIN: 'Verify your Accounts email again to continue.',
        ACCOUNTS_DEVICE_VERIFY_REQUIRED: 'First verify your Accounts email on this browser/device. Verification lasts 7 days.',
        ACCOUNTS_PASSWORD_INVALID: 'Username/password is incorrect or the temporary password has expired.',
        ACCOUNTS_TOO_MANY_ATTEMPTS: 'Too many attempts. Try again after 15 minutes.',
        ACCOUNTS_PASSWORD_REQUIREMENTS: 'Enter a username and a password with 3–256 characters.',
        ACCOUNTS_INVALID_EXPIRY: 'Choose a password expiry between 1 hour and 30 days.',
        HALL_EMAIL_VERIFICATION_REQUIRED: 'Verify your personal Google email to delete this hall.',
        HALL_NOT_FOUND: 'This hall has already been removed. Refresh the seat list.',
        RECORD_CHANGED: 'Cloud changed this record. Review before overwriting.',
        DATASET_CHANGED: 'The library backup has been replaced. Close old tabs, refresh and sign in again. Previous pending edits are retained separately.',
        ROLL_ALREADY_EXISTS: 'This roll number is already assigned to another student.',
        SEAT_CONFLICT: 'This seat or shift is no longer available. Choose another seat or shift.',
        READ_ONLY_PREVIEW: 'SQL migration is still in preview. Editing is not enabled.',
        ORIGIN_NOT_ALLOWED: 'This website has not been enabled for SQL access.'
      };
      const error = new Error(messages[result.error] || ('SQL save could not finish (' + (result.error || response.status) + '). Pending changes remain on this device.'));
      if (result.error === 'DATASET_CHANGED') {
        LMS.DB.sqlAuthorized = false;
        LMS.DB.offlineLibrary = null;
        LMS.DB.connectionErrorCode = result.error;
        LMS.Auth.endSession();
        LMS.DB.notify('auth');
      }
      if (result.error === 'ACCOUNTS_SIGN_IN_REQUIRED') LMS.AccountAccess?.clear();
      error.code = result.error; error.status = response.status; error.details = result.details; throw error;
    }
    // Ignore a response if sign-out/account switching happened while it was in flight.
    if (LMS.DB.auth?.currentUser?.uid !== user.uid) throw new Error('Account changed. Please try again.');
    return result;
  },
  students: (query, signal) => LMS.SqlApi.request('students', { query, signal }),
  student: (id, signal) => LMS.SqlApi.request('students/' + encodeURIComponent(id), { signal }),
  receipts: (studentId, cursor, signal) => LMS.SqlApi.request('student-receipts', { query: { studentId, ...cursor }, signal }),
  photo: (studentId, field = 'photo', signal) => LMS.SqlApi.request('student-photo', { query: { studentId, field }, signal }),
  status: () => LMS.SqlApi.request('migration-status'),
  operation: operation => LMS.SqlApi.request('operations', { method: 'POST', body: operation }),
  backup: () => LMS.SqlApi.request('backup'),
  asset: (recordKey, field) => LMS.SqlApi.request('asset', { query: { recordKey, field } })
};

LMS.usePhotoSource = src => {
  const [loaded, setLoaded] = useState({ key: null, source: null, error: '' });
  const remote = typeof src === 'string' && src.startsWith('lms-photo:');
  useEffect(() => {
    if (!remote) return;
    let cancelled = false;
    const match = src.match(/^lms-photo:([^:]+):(photo|formPhoto)(?::[a-zA-Z0-9-]+)?$/);
    if (!match) { setLoaded({ key: src, error: 'Photo unavailable.' }); return; }
    LMS.SqlApi.asset(decodeURIComponent(match[1]), match[2]).then(result => {
      if (!cancelled) setLoaded({ key: src, source: result.source, error: '' });
    }).catch(() => { if (!cancelled) setLoaded({ key: src, source: null, error: 'Could not load photo.' }); });
    return () => { cancelled = true; };
  }, [src, remote]);
  return remote ? loaded.key === src ? loaded : { source: null, error: '' } : { source: src, error: '' };
};
LMS.SqlImage = ({ src, ...props }) => {
  const photo = LMS.usePhotoSource(src);
  return photo.source ? h('img', { ...props, src: photo.source }) : html`<span role="status">${photo.error || 'Loading photo…'}</span>`;
};
