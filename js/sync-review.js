window.LMS = window.LMS || {};
(() => {
  const editable = {
    students: ['name','rollNo','monthlyFee','assignedSeat','shift'],
    payments: ['studentId','amount','discount','date','time','method','months','note'],
    expenses: ['amount','date','category','description','method'],
    pendingWork: ['title','description','completed'],
    halls: ['name','seatCount','seatPrefix'], shifts: ['name','startTime','endTime']
  };
  const numberFields = new Set(['monthlyFee','amount','discount','months','seatCount']);
  const imageFields = new Set(['photo', 'formPhoto', 'qrCode']);
  const summarize = value => JSON.stringify(value, (key, item) => imageFields.has(key) ? '[image retained]' : item, 2);
  const fieldLabels = { name: 'Name', rollNo: 'Roll number', monthlyFee: 'Monthly fee', assignedSeat: 'Seat',
    shift: 'Shift', studentId: 'Student', amount: 'Amount', discount: 'Discount', date: 'Payment date',
    time: 'Time', method: 'Payment method', months: 'Months paid', note: 'Note', seatCount: 'Number of seats',
    seatPrefix: 'Seat label', startTime: 'Start time', endTime: 'End time', category: 'Category',
    description: 'Description', _deleted: 'Deleted', pastHistory: 'Membership history', formPhoto: 'Form photo' };
  const recordLabels = { students: 'Student', payments: 'Payment', attendance: 'Attendance', expenses: 'Expense',
    halls: 'Hall', shifts: 'Shift', pendingWork: 'Task', settings: 'Settings' };
  const fieldHelp = { name: 'Enter the student’s name.', rollNo: 'Enter the correct roll number.',
    monthlyFee: 'Enter a monthly fee greater than ₹0.', amount: 'Enter the payment amount, ₹0 or more.',
    discount: 'Enter the discount, or enter 0 if there is none.', date: 'Choose the date shown on the receipt.',
    studentId: 'Choose the student whose name is on the receipt.', status: 'Choose Present or Absent.' };
  const correction = (issue, key) => {
    const fields = issue.details?.fields || [];
    switch (issue.code) {
      case 'RECORD_CHANGED': return { title: 'This entry changed in the online library.', next: 'Tap Compare with saved entry. Check the fields that differ and change only the ones that are wrong.' };
      case 'ROLL_ALREADY_EXISTS': return { title: `Roll number ${issue.details?.conflictingStudent?.rollNo || 'entered'} is already in use.`, next: 'Correct the Roll number on this entry.', fields: ['rollNo'] };
      case 'INVALID_STUDENT': return { title: 'Some student details need correction.', next: 'Correct the fields marked below.', fields: fields.length ? fields : ['name', 'rollNo', 'monthlyFee'] };
      case 'INVALID_PAYMENT': return { title: 'Some payment details need correction.', next: 'Check the receipt and correct the fields marked below.', fields: fields.length ? fields : ['amount', 'discount', 'date'] };
      case 'STUDENT_NOT_FOUND': return key === 'payments'
        ? { title: 'The student linked to this payment could not be found.', next: 'Choose the correct student from the list.', fields: ['studentId'] }
        : { title: 'The student linked to this entry could not be found.', next: 'Ask the manager to check the student record.' };
      case 'SEAT_CONFLICT': return { title: 'This seat is unavailable for the selected shift.', next: key === 'students' ? 'Choose an available seat for this student, or change the shift.' : 'Ask the manager to check the seat and shift assigned to this entry.', fields: key === 'students' ? ['assignedSeat', 'shift'] : [] };
      case 'INVALID_ATTENDANCE': return { title: 'This attendance entry could not be saved.', next: 'Check Present or Absent. If that is correct, ask the manager to check the date and student.' };
      case 'ACCOUNTS_SIGN_IN_REQUIRED': return { title: 'Accounts needs verification.', next: 'Open Accounts, verify your email, then retry this save.' };
      case 'PHOTO_CHANGED': return { title: 'The photo linked to this entry is unavailable.', next: 'Ask the manager to check the photo before retrying this save.' };
      default: return { title: 'This entry is waiting to save.', next: 'Ask the manager to review the details below.' };
    }
  };
  const fieldValue = (field, value) => {
    if (value == null || value === '') return '—';
    if (imageFields.has(field)) return 'Image present';
    if (typeof value === 'boolean') return value ? 'Yes' : 'No';
    if (field === 'assignedSeat') return LMS.formatSeatLabel(value, LMS.DB.localLoad('halls', []));
    if (field === 'shift') return LMS.DB.localLoad('shifts', []).find(shift => shift.id === value)?.name || 'Previous shift';
    if (field === 'studentId') return LMS.DB.localLoad('students', []).find(student => student.id === value)?.name || 'Student unavailable';
    if (Array.isArray(value)) return `${value.length} entries`;
    return typeof value === 'object' ? 'See manager details' : String(value);
  };
  const differences = (cloud, pending) => {
    if (cloud === null || pending === null || typeof cloud !== 'object' || typeof pending !== 'object') return [];
    return [...new Set([...Object.keys(cloud), ...Object.keys(pending)])].filter(field =>
      (field === '_deleted' || field !== 'id' && !field.startsWith('_')) && summarize(cloud[field]) !== summarize(pending[field]));
  };
  const privateOperation = operation => operation.changes.some(change => change.key === 'expenses' || change.key === 'activityLog' && !LMS.isVisibleActivity(change.value));
  const label = change => {
    const student = LMS.DB.localLoad('students', []).find(item => item.id === (change.value?.studentId || (change.key === 'attendance' ? change.id?.split('/')[1] : change.id)));
    const name = change.value?.name || change.value?.studentName || student?.name;
    const roll = change.value?.rollNo || student?.rollNo;
    return `${recordLabels[change.key] || 'Entry'}${name ? ' · ' + name : ''}${roll ? ' · Roll ' + roll : ''}${change.key === 'payments' && change.value?.date ? ' · ' + LMS.formatDate(change.value.date) : ''}`;
  };

  // Only a definitively rejected transaction may be corrected. Unknown network
  // outcomes keep their original ID and payload for safe idempotent replay.
  LMS.DB.repairSyncOperation = async function(draft, value, cloudBase) {
    const db = this, scope = draft.scope;
    if (db.processing || db.switching || db.pending.length || db.scope !== scope) throw new Error('Saving is in progress. Reopen the review after it finishes.');
    db.processing = true;
    try {
      await LMS.SyncQueue.withLock(scope, async () => {
        await db.writing;
        if (scope !== db.scope || db.pending.length) throw new Error('The page changed. Reopen this review.');
        const disk = await LMS.Store.readScope(scope), queue = disk.offline_queue || [];
        const operation = queue.find(item => item.id === draft.operation.id);
        if (!operation?.syncIssue || JSON.stringify(operation) !== JSON.stringify(draft.operation)) throw new Error('This pending save changed in another tab. Reopen review.');
        if (privateOperation(operation) && !LMS.AccountAccess?.session()) throw new Error('Verify your Accounts email before correcting this private entry.');
        const change = operation.changes[draft.index];
        if (change.value && typeof change.value === 'object' && (value?.id !== change.value.id || value?._rev !== change.value._rev || value?._deleted !== change.value._deleted)) throw new Error('Record identity, revision and deletion status cannot be changed here.');
        const updated = structuredClone(queue), operationIndex = queue.indexOf(operation), replacement = updated[operationIndex];
        replacement.id = crypto.randomUUID(); delete replacement.syncIssue;
        const corrected = replacement.changes[draft.index]; corrected.value = value;
        if (cloudBase !== undefined) corrected.base = cloudBase;
        // Carry a correction through later copies only where that field is still
        // unchanged; preserve intentional later edits and all revision links.
        const fields = value && typeof value === 'object' ? Object.keys(value).filter(key => JSON.stringify(value[key]) !== JSON.stringify(change.value?.[key])) : [];
        for (let opIndex = operationIndex; opIndex < updated.length; opIndex++) {
          for (let index = 0; index < updated[opIndex].changes.length; index++) {
            if (opIndex === operationIndex && index <= draft.index) continue;
            const later = updated[opIndex].changes[index];
            if (later.key !== change.key || later.id !== change.id) continue;
            // Such entries have not been sent: the scheduler holds dependencies.
            fields.forEach(key => { if (JSON.stringify(later.value?.[key]) === JSON.stringify(change.value?.[key])) later.value[key] = value[key]; });
          }
        }
        const last = updated.flatMap(item => item.changes).filter(item => item.key === change.key && item.id === change.id).at(-1);
        const writes = [{ key: '_syncRepair/' + operation.id, value: { original: queue, corrected: updated, at: new Date().toISOString() } }];
        const path = change.key + (change.id ? '/' + change.id : '');
        if (change.key === 'attendance') {
          const [day, student] = change.id.split('/'), next = { ...(disk['attendance/' + day] || {}) };
          if (last.value === null) delete next[student]; else next[student] = last.value;
          writes.push({ key: 'attendance/' + day, value: next });
        } else writes.push({ key: path, value: last.value });
        const remaining = await LMS.Store.commit(scope, writes, current => {
          if (JSON.stringify(current) !== JSON.stringify(queue)) throw new Error('Another tab changed pending saves. Reopen review.');
          return updated;
        });
        if (scope === db.scope) {
          db.cache.offline_queue = remaining;
          // Do not overwrite a new in-memory edit made during the disk commit.
          if (!db.pending.some(item => item.key === change.key && item.id === change.id)) {
            if (change.key === 'attendance') {
              const [day] = change.id.split('/'); db.cache.attendance = { ...db.localLoad('attendance', {}), [day]: writes.at(-1).value };
            } else if (Array.isArray(db.cache[change.key])) db.cache[change.key] = db.cache[change.key].map(item => item.id === change.id ? last.value : item);
            else db.cache[change.key] = last.value;
          }
          db.error = ''; db.notify(change.key); db.channel?.postMessage({ scope });
        }
      });
    } finally { db.processing = false; db.notify('status'); }
    await db.processOfflineQueue();
  };

  LMS.SyncReview = () => {
    LMS.useSyncStatus();
    const [draft, setDraft] = useState(null), [busy, setBusy] = useState(false), [message, setMessage] = useState('');
    useEffect(() => { if (draft && draft.scope !== LMS.DB.scope) setDraft(null); }, [LMS.DB.scope, draft]);
    const plan = LMS.SyncQueue.plan(LMS.DB.localLoad('offline_queue', []));
    const begin = async (operation, index) => {
      setMessage('');
      if (privateOperation(operation) && !LMS.AccountAccess?.session()) { setMessage('Open Accounts and verify your personal email to review this private entry.'); return; }
      const details = operation.syncIssue.details || {};
      if (index === undefined) index = Number.isInteger(details.changeIndex) ? details.changeIndex : operation.changes.findIndex(item => item.key === details.key && item.id === details.id);
      if (index < 0 || index >= operation.changes.length || index === undefined) index = 0;
      setDraft({ operation: structuredClone(operation), index, scope: LMS.DB.scope, value: structuredClone(operation.changes[index].value), cloud: null, rebase: false });
    };
    const compare = async () => {
      setBusy(true); setMessage('');
      try {
        const change = draft.operation.changes[draft.index];
        const cloud = await LMS.SqlApi.request('sync-record', { query: { key: change.key, id: change.id } });
        setDraft(old => old && old.operation.id === draft.operation.id && old.index === draft.index ? { ...old, cloud, rebase: false } : old);
      } catch (error) { setMessage(error.message); } finally { setBusy(false); }
    };
    const save = async () => {
      const change = draft.operation.changes[draft.index];
      let value = draft.value;
      if (draft.advanced) { try { value = JSON.parse(draft.raw); } catch { setMessage('The record must be valid JSON. No changes were saved.'); return; } }
      if (change.key !== 'attendance' && (!value || typeof value !== 'object' || Array.isArray(value))) { setMessage('This record must be an object. No changes were saved.'); return; }
      if (change.key === 'students' && (!String(value.rollNo || '').trim() || !String(value.name || '').trim() || !(Number(value.monthlyFee) > 0))) { setMessage('Name, roll number and a positive monthly fee are required.'); return; }
      if (change.key === 'payments' && (!LMS.validDate(value.date) || value.amount === '' || value.amount == null || !Number.isFinite(Number(value.amount)) || Number(value.amount) < 0 || !Number.isFinite(Number(value.discount ?? 0)) || Number(value.discount ?? 0) < 0)) { setMessage('Check the receipt: use a valid date and non-negative amount/discount.'); return; }
      if (draft.operation.syncIssue.code === 'RECORD_CHANGED' && !draft.rebase) { setMessage('Compare the cloud record and confirm your choice before saving a conflicting version.'); return; }
      if (!confirm('Save this correction and retry? If you selected cloud replacement, the reviewed pending version will replace that cloud record. The original pending data is retained locally.')) return;
      setBusy(true); setMessage('');
      try { await LMS.DB.repairSyncOperation(draft, value, draft.rebase ? draft.cloud.base : undefined); setDraft(null); setMessage('Correction saved. Any remaining issue is listed below.'); }
      catch (error) { setMessage(error.message); } finally { setBusy(false); }
    };
    const change = draft?.operation.changes[draft.index];
    const conflict = draft?.operation.syncIssue.code === 'RECORD_CHANGED';
    const changedFields = draft?.cloud ? differences(draft.cloud.value, change.value) : [];
    const guidance = draft ? correction(draft.operation.syncIssue, change.key) : null;
    const markedFields = guidance?.fields || changedFields;
    const editField = key => {
      const current = draft.value[key] ?? '';
      const update = event => {
        const input = event.target.value;
        setDraft(old => ({ ...old, value: { ...old.value, [key]: numberFields.has(key) && input !== '' ? Number(input) : input || (['assignedSeat', 'shift'].includes(key) ? null : '') } }));
      };
      let choices;
      if (key === 'studentId') choices = LMS.DB.localLoad('students', []).map(student => [student.id, student.name + ' · Roll ' + student.rollNo]);
      if (key === 'shift') choices = LMS.DB.localLoad('shifts', []).map(shift => [shift.id, shift.name]);
      if (key === 'assignedSeat') choices = LMS.DB.localLoad('halls', []).flatMap(hall =>
        Array.from({ length: Number(hall.seatCount) || 0 }, (_, index) => {
          const id = hall.id + '-' + (index + 1);
          return [id, LMS.formatSeatLabel(id, [hall])];
        }));
      if (choices && current && !choices.some(([id]) => id === current)) choices.unshift([current, 'Previous selection (unavailable)']);
      return html`<label key=${key}><strong>${fieldLabels[key] || key}</strong>
        ${choices ? html`<select class="input-field" value=${current} onChange=${update}>
          <option value="">${key === 'assignedSeat' ? 'No seat' : 'Choose ' + fieldLabels[key].toLowerCase()}</option>
          ${choices.map(([id, text]) => html`<option key=${id} value=${id}>${text}</option>`)}</select>`
          : html`<input class="input-field" type=${numberFields.has(key) ? 'number' : key === 'date' ? 'date' : 'text'} step=${numberFields.has(key) ? 'any' : undefined} value=${current} onInput=${update} />`}
        ${markedFields.includes(key) && fieldHelp[key] && html`<small>${fieldHelp[key]}</small>`}
      </label>`;
    };
    return html`<section class="sync-review">
      ${message && html`<p role="status">${message}</p>`}
      ${plan.filter(item => item.operation.syncIssue).map(({ operation }) => {
        const rejectedChange = operation.changes[operation.syncIssue.details?.changeIndex] || operation.changes[0];
        const summary = correction(operation.syncIssue, rejectedChange?.key);
        return html`<article class="sync-issue" key=${operation.id}>
        <strong>${privateOperation(operation) && !LMS.AccountAccess?.session() ? 'Private Accounts entry' : operation.changes.filter(item => item.key !== 'activityLog').map(label).join(' / ') || 'Activity update'}</strong>
        <p>${summary.title} ${summary.next}</p>
        ${operation.syncIssue.code === 'ACCOUNTS_SIGN_IN_REQUIRED' ? html`<button type="button" class="btn btn-secondary btn-sm"
          disabled=${busy || LMS.DB.processing || !LMS.AccountAccess?.session()}
          onClick=${() => LMS.DB.processOfflineQueue({ retryIssueId: operation.id })}>Retry this save</button>`
          : html`<button type="button" class="btn btn-secondary btn-sm" disabled=${busy} onClick=${() => begin(operation)}>Open entry</button>`}
        </article>`;
      })}
      <${LMS.Modal} isOpen=${!!draft} onClose=${() => !busy && setDraft(null)} title="Review pending save" size="lg">
        ${draft && html`<div class="space-y-4"><p><strong>${guidance.title}</strong> ${guidance.next}</p>
          <p>${label(change)}</p>
          ${draft.operation.changes.filter(item => item.key !== 'activityLog').length > 1 && html`<label class="block">Entry<select class="input-field" disabled=${busy} value=${draft.index} onChange=${event => begin(draft.operation, Number(event.target.value))}>${draft.operation.changes.map((item, index) => item.key !== 'activityLog' && html`<option key=${index} value=${index}>${label(item)}</option>`)}</select></label>`}
          ${(!conflict || draft.cloud) && html`<div class="sync-fields">${(editable[change.key] || [])
            .filter(key => markedFields.length ? markedFields.includes(key) : key in (draft.value || {})).map(editField)}</div>`}
          ${change.key === 'attendance' && html`<label>Status<select class="input-field" value=${String(typeof draft.value === 'object' && draft.value ? draft.value.status : draft.value)} onChange=${event => setDraft(old => ({ ...old, value: old.value && typeof old.value === 'object' ? { ...old.value, status: event.target.value === 'true' } : event.target.value === 'true' }))}><option value="true">Present</option><option value="false">Absent</option></select></label>`}
          ${conflict && html`<button class="btn btn-secondary" disabled=${busy} onClick=${compare}>Compare with saved entry</button>`}
          ${draft.cloud && html`<div class="space-y-3">
            ${changedFields.length > 0 && html`<div class="overflow-x-auto"><table class="w-full text-left text-sm">
              <caption class="text-left">Differences before your corrections</caption>
              <thead><tr><th scope="col">Field</th><th scope="col">Cloud</th><th scope="col">Pending on this device</th></tr></thead>
              <tbody>${changedFields.map(field => html`<tr key=${field}><th scope="row" class="align-top p-2">${fieldLabels[field] || field}</th><td class="align-top p-2"><pre class="sync-record-json">${fieldValue(field, draft.cloud.value[field])}</pre></td><td class="align-top p-2"><pre class="sync-record-json">${fieldValue(field, change.value[field])}</pre></td></tr>`)}</tbody>
            </table></div>`}
            ${draft.cloud.value === null && html`<p>The cloud has no current value for this record.</p>`}
          </div>`}
          <details class="staff-status-details"><summary>Details for manager</summary>
            <p>${draft.operation.syncIssue.code} · ${draft.operation.syncIssue.details?.reason || draft.operation.syncIssue.message}</p>
            <pre class="sync-record-json">${summarize(draft.value)}</pre>
            ${draft.cloud && html`<pre class="sync-record-json">${summarize(draft.cloud.value)}</pre>`}
            <label><input type="checkbox" checked=${!!draft.advanced} onChange=${event => setDraft(old => ({ ...old, advanced: event.target.checked, raw: JSON.stringify(old.value, null, 2) }))} /> Edit all fields</label>
            ${draft.advanced && html`<textarea class="input-field sync-record-json" rows="12" value=${draft.raw} onChange=${event => setDraft(old => ({ ...old, raw: event.target.value }))} />`}
          </details>
          ${draft.cloud && conflict && html`<label class="block"><input type="checkbox" checked=${draft.rebase} onChange=${event => setDraft(old => ({ ...old, rebase: event.target.checked }))} /> Replace the entire cloud record with the pending version as edited above.</label>`}
          ${message && html`<p role="status">${message}</p>`}<button class="btn btn-primary" disabled=${busy || conflict && !draft.rebase} onClick=${save}>${busy ? 'Saving…' : 'Save correction & retry'}</button>
        </div>`}
      </${LMS.Modal}>
    </section>`;
  };
})();
