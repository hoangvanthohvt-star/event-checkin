import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/+esm';
import { SUPABASE_URL, SUPABASE_ANON_KEY } from './config.js';

// ===================================================================
//  Helpers
// ===================================================================
const $app = document.getElementById('app');

/** Tạo DOM an toàn (không dùng innerHTML → không bị XSS từ tên khách). */
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : String(kid));
  }
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (['value', 'checked', 'selected', 'disabled'].includes(k)) el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  return el;
}

function toast(msg, type = 'info') {
  const t = h('div', { class: `toast ${type}`, role: type === 'error' ? 'alert' : 'status' }, msg);
  document.getElementById('toasts').append(t);
  setTimeout(() => t.remove(), type === 'error' ? 6000 : 3000);
}

function openModal(title, body, actions = []) {
  const dlg = h('dialog', { class: 'modal' },
    h('form', { method: 'dialog', class: 'modal-inner', onsubmit: (e) => e.preventDefault() },
      h('div', { class: 'modal-head' },
        h('h2', null, title),
        h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Close', onclick: () => close() }, '✕')),
      h('div', { class: 'modal-body' }, body),
      actions.length ? h('div', { class: 'modal-actions' }, actions) : null));
  const close = () => { dlg.close(); dlg.remove(); };
  dlg.addEventListener('cancel', (e) => { e.preventDefault(); close(); });
  document.body.append(dlg);
  dlg.showModal();
  return close;
}

function confirmBox(message, okLabel = 'OK', danger = false) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); close(); } };
    const close = openModal('Confirm', h('p', null, message), [
      h('button', { type: 'button', class: 'btn', onclick: () => finish(false) }, 'Cancel'),
      h('button', { type: 'button', class: `btn ${danger ? 'danger' : 'primary'}`, onclick: () => finish(true) }, okLabel),
    ]);
  });
}

const todayStr = () => new Date().toLocaleDateString('sv'); // YYYY-MM-DD theo giờ máy
const fmtDate = (d) => { const [y, m, dd] = d.split('-'); return `${dd}/${m}/${y}`; };
const fmtTime = (ts) => ts ? new Date(ts).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : '';
const fmtDateTime = (ts) => new Date(ts).toLocaleString('en-GB', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' });
const norm = (s) => (s || '').toString().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase();
const hhmm = (t) => (t || '').slice(0, 5);

const STATUS = {
  registered: { label: 'Registered', cls: 'st-reg' },
  checked_in: { label: 'Checked in', cls: 'st-in' },
  no_show:    { label: 'Absent (no-show)', cls: 'st-no' },
  cancelled:  { label: 'Cancelled', cls: 'st-cx' },
};
const statusBadge = (s) => h('span', { class: `badge ${STATUS[s].cls}` }, STATUS[s].label);

function errMsg(error) {
  if (!error) return 'Unknown error';
  if (error.code === '42501' && /row-level security|permission denied/i.test(error.message)) return 'You do not have permission to do this';
  return error.message || String(error);
}

// ===================================================================
//  State
// ===================================================================
const S = {
  me: null, rooms: [], slots: [], settings: null,
  date: todayStr(), rows: [],
  tab: 'overview',
  filters: { room: '', slot: '', status: '', q: '' },
  staffRoom: null, staffSlot: null, staffQ: '',
  staffList: [], assignments: [], logs: [], meetings: [],
};

if (SUPABASE_URL.includes('YOUR-PROJECT') || SUPABASE_ANON_KEY.includes('YOUR-')) {
  $app.replaceChildren(h('div', { class: 'center card narrow' },
    h('h1', null, 'Not configured'),
    h('p', null, 'Open ', h('code', null, 'config.js'), ' and fill in SUPABASE_URL and the project anon/publishable key.')));
  throw new Error('Missing config');
}

const sb = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

// Link đăng nhập hết hạn / đã dùng: Supabase trả lỗi trên URL (#error=...). Dọn URL và báo dễ hiểu.
const LOGIN_ERROR = (() => {
  const p = new URLSearchParams(location.hash.slice(1));
  if (!p.get('error')) return null;
  history.replaceState(null, '', location.pathname + location.search);
  return p.get('error_code') === 'otp_expired'
    ? 'This sign-in link has expired or was already used. Please request a new one.'
    : (p.get('error_description') || 'Sign-in failed.').replace(/\+/g, ' ');
})();
const isAdmin = () => S.me?.role === 'admin';
const roomName = (id) => S.rooms.find((r) => r.id === id)?.name ?? `Room ${id}`;
const slotById = (id) => S.slots.find((s) => s.id === id);
const slotLabel = (id) => slotById(id)?.label ?? `#${id}`;
/** Khung giờ đã kết thúc chưa (theo giờ máy). */
const slotEnded = (date, slotId) => {
  const sl = slotById(slotId);
  return !!sl && new Date(`${date}T${hhmm(sl.end_time)}:00`) <= new Date();
};
/** Kết quả tham dự để lưu trữ: Attended / Absent / Cancelled / Not checked in (cuộc họp chưa kết thúc). */
const attendanceOf = (r) => r.status === 'checked_in' ? 'Attended'
  : r.status === 'cancelled' ? 'Cancelled'
  : r.status === 'no_show' || slotEnded(r.event_date, r.slot_id) ? 'Absent' : 'Not checked in';
const meetingOf = (roomId, slotId) => S.meetings.find((m) => m.room_id === roomId && m.slot_id === slotId);
const meetingText = (m) => m ? (m.host ? `${m.title} · ${m.host}` : m.title) : '';
const activeCount = (rows) => rows.filter((r) => r.status !== 'cancelled').length;

// ===================================================================
//  Boot & auth
// ===================================================================
let booted = false;
let channel = null;

sb.auth.onAuthStateChange((event, session) => {
  if (event === 'SIGNED_OUT') { booted = false; teardown(); renderLogin(); }
  else if (session && !booted && (event === 'SIGNED_IN' || event === 'INITIAL_SESSION')) { boot(); }
  else if (!session && event === 'INITIAL_SESSION') { renderLogin(); }
});

function teardown() {
  if (channel) { sb.removeChannel(channel); channel = null; }
  Object.assign(S, { me: null, rows: [], staffList: [], assignments: [], logs: [], meetings: [] });
}

async function boot() {
  booted = true;
  $app.replaceChildren(h('div', { class: 'center muted' }, 'Loading…'));
  const { data: me, error } = await sb.rpc('get_me');
  if (error) { booted = false; return renderFatal(errMsg(error)); }
  if (!me) return renderNoAccess();
  S.me = me;

  const [rooms, slots, settings] = await Promise.all([
    sb.from('rooms').select('*').order('sort_order'),
    sb.from('time_slots').select('*').order('start_time'),
    sb.from('settings').select('*').single(),
  ]);
  const err = rooms.error || slots.error || settings.error;
  if (err) { booted = false; return renderFatal(errMsg(err)); }
  S.rooms = rooms.data; S.slots = slots.data; S.settings = settings.data;
  S.date = pickDefaultDate();

  channel = sb.channel('attendees-live')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'attendees' }, () => scheduleRefresh())
    .on('postgres_changes', { event: '*', schema: 'public', table: 'meetings' }, () => scheduleRefresh())
    .subscribe();

  await refresh();
}

function pickDefaultDate() {
  const dates = [...(S.settings.event_dates || [])].sort();
  if (!dates.length) return todayStr();
  const t = todayStr();
  return dates.includes(t) ? t : (dates.find((d) => d >= t) ?? dates[dates.length - 1]);
}

let refreshTimer = null;
function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(refresh, 400);
}

/** Supabase trả tối đa 1000 dòng mỗi lần → đọc theo trang cho đủ. */
async function fetchAll(makeQuery, pageSize = 1000) {
  const out = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await makeQuery().range(from, from + pageSize - 1);
    if (error) return { data: null, error };
    out.push(...data);
    if (data.length < pageSize) return { data: out, error: null };
  }
}
const attendeesOn = (d) => fetchAll(() => sb.from('attendees').select('*').eq('event_date', d).order('slot_id').order('created_at').order('id'));

async function refresh() {
  const [att, mt] = await Promise.all([
    attendeesOn(S.date),
    sb.from('meetings').select('*').eq('event_date', S.date),
  ]);
  if (att.error) { toast(errMsg(att.error), 'error'); return; }
  S.rows = att.data;
  S.meetings = mt.error ? [] : mt.data;
  if (isAdmin() && S.tab === 'staff') await loadStaff();
  if (isAdmin() && S.tab === 'log') await loadLogs();
  render();
}

function render() {
  // Giữ focus + vị trí con trỏ khi vẽ lại (vd. đang gõ ô tìm kiếm thì có cập nhật realtime)
  const active = document.activeElement;
  const keep = active?.id ? { id: active.id, start: active.selectionStart, end: active.selectionEnd } : null;
  const scroll = window.scrollY;
  $app.replaceChildren(isAdmin() ? AdminView() : StaffView());
  if (keep) {
    const el = document.getElementById(keep.id);
    if (el) { el.focus(); try { el.setSelectionRange(keep.start, keep.end); } catch { /* select/date */ } }
  }
  window.scrollTo(0, scroll);
}

// ===================================================================
//  Login
// ===================================================================
function renderLogin() {
  let email = '';
  const msg = h('p', { class: 'muted small' });
  const codeBox = h('div', { class: 'stack', hidden: true },
    h('label', { for: 'otp' }, 'Or enter the 6-digit code from the email'),
    h('input', { id: 'otp', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 10, placeholder: '123456' }),
    h('button', { type: 'button', class: 'btn primary', onclick: verifyCode }, 'Verify code'));

  async function send(e) {
    e.preventDefault();
    email = e.target.email.value.trim().toLowerCase();
    if (!email) return;
    const btn = e.target.querySelector('button');
    btn.disabled = true;
    const { error } = await sb.auth.signInWithOtp({
      email, options: { emailRedirectTo: location.origin + location.pathname },
    });
    btn.disabled = false;
    if (error) return toast(errMsg(error), 'error');
    msg.textContent = `We sent a sign-in link to ${email}. Open it on this device to sign in.`;
    codeBox.hidden = false;
  }

  async function verifyCode() {
    const token = document.getElementById('otp').value.trim();
    if (!token) return;
    const { error } = await sb.auth.verifyOtp({ email, token, type: 'email' });
    if (error) toast(errMsg(error), 'error');
  }

  $app.replaceChildren(h('div', { class: 'center' },
    h('div', { class: 'card narrow stack' },
      h('h1', null, 'Sign in'),
      h('p', { class: 'muted' }, 'Use the email address your admin has granted access to.'),
      LOGIN_ERROR ? h('p', { class: 'error small' }, LOGIN_ERROR) : null,
      h('form', { class: 'stack', onsubmit: send },
        h('label', { for: 'email' }, 'Email'),
        h('input', { id: 'email', name: 'email', type: 'email', required: true, autocomplete: 'email', placeholder: 'ten@congty.com' }),
        h('button', { class: 'btn primary', type: 'submit' }, 'Send sign-in link')),
      msg, codeBox)));
}

function renderNoAccess() {
  $app.replaceChildren(h('div', { class: 'center' }, h('div', { class: 'card narrow stack' },
    h('h1', null, 'No access yet'),
    h('p', null, 'This account is not on the staff list. Please ask an admin to assign you a room.'),
    h('button', { class: 'btn', onclick: () => sb.auth.signOut() }, 'Sign out'))));
}

function renderFatal(message) {
  $app.replaceChildren(h('div', { class: 'center' }, h('div', { class: 'card narrow stack' },
    h('h1', null, 'Something went wrong'), h('p', null, message),
    h('button', { class: 'btn', onclick: () => location.reload() }, 'Reload'),
    h('button', { class: 'btn', onclick: () => sb.auth.signOut() }, 'Sign out'))));
}

// ===================================================================
//  Shared UI pieces
// ===================================================================
function TopBar(extra) {
  return h('header', { class: 'topbar' },
    h('div', { class: 'brand' },
      h('strong', null, S.settings.event_name),
      h('span', { class: 'muted small' }, isAdmin() ? 'Admin' : 'Room staff')),
    extra,
    h('div', { class: 'who' },
      h('span', { class: 'muted small ellipsis' }, S.me.full_name || S.me.email),
      h('button', { class: 'btn ghost small', onclick: () => sb.auth.signOut() }, 'Sign out')));
}

function DatePicker() {
  const dates = [...(S.settings.event_dates || [])].sort();
  const onchange = async (e) => { S.date = e.target.value; S.staffSlot = null; await refresh(); };
  if (dates.length) {
    if (!dates.includes(S.date)) dates.push(S.date);
    return h('select', { id: 'date-pick', 'aria-label': 'Date', onchange, value: S.date },
      dates.sort().map((d) => h('option', { value: d }, fmtDate(d))));
  }
  return h('input', { id: 'date-pick', type: 'date', 'aria-label': 'Date', value: S.date, onchange });
}

async function updateAttendee(id, patch) {
  const { data, error } = await sb.from('attendees').update(patch).eq('id', id).select('id');
  if (error) { toast(errMsg(error), 'error'); return false; }
  if (!data?.length) { toast('You cannot edit this guest', 'error'); return false; }
  await refresh();
  return true;
}

/** Mỗi khách gói gọn 1 dòng: tên · công ty · trạng thái · nút. Chi tiết (SĐT, email, ghi chú) xem khi rê chuột hoặc bấm ✎. */
function AttendeeRow(r, { showPlace = false } = {}) {
  const checked = r.status === 'checked_in';
  const details = [r.full_name, r.company, r.phone, r.email, r.note && `Note: ${r.note}`,
    r.is_walk_in && 'Walk-in', checked && `Checked in at ${fmtTime(r.checked_in_at)}${r.checked_in_by ? ` by ${r.checked_in_by}` : ''}`].filter(Boolean).join('\n');
  return h('li', { class: `att ${r.status}`, title: details },
    showPlace ? h('span', { class: 'att-place' }, `${roomName(r.room_id).replace(/^Room\s*/i, 'R')} ${hhmm(slotById(r.slot_id)?.start_time)}`) : null,
    h('span', { class: 'att-line' },
      h('span', { class: 'att-name' }, r.full_name),
      r.company ? h('span', { class: 'att-co' }, r.company) : null),
    r.note ? h('span', { class: 'att-flag', 'aria-label': `Note: ${r.note}` }, '✱') : null,
    r.is_walk_in ? h('span', { class: 'att-flag walk', 'aria-label': 'Walk-in' }, 'W') : null,
    checked ? h('span', { class: 'att-time' }, fmtTime(r.checked_in_at))
      : r.status === 'registered' ? (slotEnded(r.event_date, r.slot_id) && !r.is_walk_in ? h('span', { class: 'badge st-no' }, 'Absent') : null)
      : r.status === 'no_show' ? h('span', { class: 'badge st-no' }, 'Absent') : statusBadge(r.status),
    r.status === 'cancelled'
      ? h('button', { class: 'btn xs', onclick: () => updateAttendee(r.id, { status: 'registered' }) }, 'Restore')
      : h('button', {
          class: `btn xs ${checked ? '' : 'primary'}`,
          'aria-label': checked ? `Undo check-in for ${r.full_name}` : `Check in ${r.full_name}`,
          onclick: () => updateAttendee(r.id, { status: checked ? 'registered' : 'checked_in' }),
        }, checked ? 'Undo' : 'Check in'),
    h('button', { class: 'icon-btn xs', 'aria-label': `Edit ${r.full_name}`, title: 'Edit', onclick: (e) => { e.stopPropagation(); editAttendee(r); } }, '✎'));
}

function editAttendee(r) {
  const isNew = !r.id;
  const admin = isAdmin();
  const f = (name, label, attrs = {}) => h('label', { class: 'field' }, label,
    h('input', { name, value: r[name] ?? '', ...attrs }));

  const allowedRooms = admin ? S.rooms : S.rooms.filter((x) => staffRoomIds().includes(x.id));
  const form = h('div', { class: 'grid-form' },
    f('full_name', 'Full name *', { required: true, autocomplete: 'off' }),
    f('phone', 'Phone', { type: 'tel', autocomplete: 'off' }),
    f('email', 'Email', { type: 'email', autocomplete: 'off' }),
    f('company', 'Company / fund', { autocomplete: 'off' }),
    h('label', { class: 'field wide' }, 'Note', h('textarea', { name: 'note', rows: 2, value: r.note ?? '' })),
    h('label', { class: 'field' }, 'Status',
      h('select', { name: 'status', value: r.status ?? (r.is_walk_in ? 'checked_in' : 'registered') },
        Object.entries(STATUS).map(([k, v]) => h('option', { value: k }, v.label)))),
    h('label', { class: 'field checkbox' },
      h('input', { type: 'checkbox', name: 'is_walk_in', checked: !!r.is_walk_in }), 'Walk-in guest'),
    // Chỉ admin được đổi phòng/khung giờ/ngày của khách đã có. Người trực chỉ chọn khi thêm mới.
    (admin || isNew) ? [
      h('label', { class: 'field' }, 'Room',
        h('select', { name: 'room_id', value: String(r.room_id ?? allowedRooms[0]?.id) },
          allowedRooms.map((x) => h('option', { value: x.id }, x.name)))),
      h('label', { class: 'field' }, 'Time slot',
        h('select', { name: 'slot_id', value: String(r.slot_id ?? S.slots[0]?.id) },
          S.slots.map((s) => h('option', { value: s.id }, s.label)))),
      admin ? h('label', { class: 'field' }, 'Date',
        h('input', { type: 'date', name: 'event_date', value: r.event_date ?? S.date })) : null,
    ] : null);

  const save = async () => {
    const val = (n) => form.querySelector(`[name=${n}]`);
    const name = val('full_name').value.trim();
    if (!name) { val('full_name').focus(); return toast('Enter the guest name', 'error'); }
    const payload = {
      full_name: name,
      phone: val('phone').value.trim() || null,
      email: val('email').value.trim() || null,
      company: val('company').value.trim() || null,
      note: val('note').value.trim() || null,
      status: val('status').value,
      is_walk_in: val('is_walk_in').checked,
    };
    if (val('room_id')) {
      payload.room_id = Number(val('room_id').value);
      payload.slot_id = Number(val('slot_id').value);
      payload.event_date = val('event_date')?.value || r.event_date || S.date;
    }
    if (isNew) {
      const { error } = await sb.from('attendees').insert(payload);
      if (error) return toast(errMsg(error), 'error');
      toast(`Added ${name}`, 'success');
      close(); await refresh();
    } else if (await updateAttendee(r.id, payload)) {
      toast('Saved', 'success'); close();
    }
  };

  const actions = [
    !isNew && admin ? h('button', { type: 'button', class: 'btn danger left', onclick: async () => {
      if (!(await confirmBox(`Permanently delete "${r.full_name}"? (The activity log keeps a record.)`, 'Delete', true))) return;
      const { error } = await sb.from('attendees').delete().eq('id', r.id);
      if (error) return toast(errMsg(error), 'error');
      toast('Deleted', 'success'); close(); await refresh();
    } }, 'Delete') : null,
    h('button', { type: 'button', class: 'btn', onclick: () => close() }, 'Close'),
    h('button', { type: 'submit', class: 'btn primary', onclick: save }, isNew ? 'Add guest' : 'Save'),
  ].filter(Boolean);
  const close = openModal(isNew ? 'Add guest' : 'Edit guest', form, actions);
  form.querySelector('[name=full_name]').focus();
}

// ===================================================================
//  STAFF VIEW (người trực phòng)
// ===================================================================
function staffRoomIds() {
  return [...new Set((S.me.assignments || [])
    .filter((a) => !a.event_date || a.event_date === S.date)
    .map((a) => a.room_id))].sort((a, b) => a - b);
}

function currentSlotId() {
  if (S.date !== todayStr()) return S.slots[0]?.id;
  const now = new Date().toTimeString().slice(0, 5);
  const cur = S.slots.find((s) => hhmm(s.start_time) <= now && now < hhmm(s.end_time))
    ?? S.slots.find((s) => hhmm(s.start_time) > now)
    ?? S.slots[S.slots.length - 1];
  return cur?.id;
}

function StaffView() {
  const roomIds = staffRoomIds();
  if (!roomIds.includes(S.staffRoom)) S.staffRoom = roomIds[0] ?? null;
  if (!S.slots.some((s) => s.id === S.staffSlot)) S.staffSlot = currentSlotId();

  const header = TopBar(h('div', { class: 'toolbar' },
    DatePicker(),
    roomIds.length > 1
      ? h('select', { id: 'room-pick', 'aria-label': 'Room', value: String(S.staffRoom),
          onchange: (e) => { S.staffRoom = Number(e.target.value); render(); } },
          roomIds.map((id) => h('option', { value: id }, roomName(id))))
      : null));

  if (!roomIds.length) {
    return h('div', null, header, h('main', { class: 'wrap' }, h('div', { class: 'card empty' },
      `You are not assigned to any room on ${fmtDate(S.date)}.`)));
  }

  const roomRows = S.rows.filter((r) => r.room_id === S.staffRoom);
  const tabs = h('nav', { class: 'slot-tabs', 'aria-label': 'Time slots' }, S.slots.map((s) => {
    const rs = roomRows.filter((r) => r.slot_id === s.id);
    const n = activeCount(rs);
    const inN = rs.filter((r) => r.status === 'checked_in').length;
    return h('button', {
      class: `slot-tab ${s.id === S.staffSlot ? 'active' : ''}`,
      'aria-pressed': String(s.id === S.staffSlot),
      onclick: () => { S.staffSlot = s.id; render(); },
    }, h('span', { class: 'slot-time' }, hhmm(s.start_time)),
      meetingOf(S.staffRoom, s.id) ? h('span', { class: 'slot-title' }, meetingOf(S.staffRoom, s.id).title) : null,
      h('span', { class: 'slot-count' }, `${inN}/${n}`));
  }));

  const slotRows = roomRows.filter((r) => r.slot_id === S.staffSlot);
  const n = activeCount(slotRows);
  const inN = slotRows.filter((r) => r.status === 'checked_in').length;
  const q = norm(S.staffQ);
  const shown = slotRows
    .filter((r) => !q || norm(`${r.full_name} ${r.phone} ${r.company} ${r.email}`).includes(q))
    .sort(sortForCheckin);

  const list = h('ul', { class: 'att-list' }, shown.map((r) => AttendeeRow(r)));
  return h('div', null, header, h('main', { class: 'wrap stack' },
    h('div', { class: 'room-head' },
      h('h1', null, roomName(S.staffRoom)),
      h('span', { class: 'muted' }, slotLabel(S.staffSlot)),
      meetingOf(S.staffRoom, S.staffSlot) ? h('span', { class: 'meeting-tag' }, meetingText(meetingOf(S.staffRoom, S.staffSlot))) : null),
    tabs,
    h('div', { class: 'stats' },
      Stat('Checked in', `${inN}/${n}`),
      Stat('Guests', n),
      Stat(slotEnded(S.date, S.staffSlot) ? 'Absent' : 'Not arrived', slotRows.filter((r) => r.status === 'registered').length)),
    h('div', { class: 'toolbar' },
      h('input', { id: 'staff-q', type: 'search', placeholder: 'Search name, phone, company…', value: S.staffQ,
        oninput: (e) => { S.staffQ = e.target.value; render(); } }),
      h('button', { class: 'btn primary',
        onclick: () => editAttendee({ room_id: S.staffRoom, slot_id: S.staffSlot, event_date: S.date, is_walk_in: true }) },
        '+ Add guest')),
    shown.length ? list : h('div', { class: 'card empty' }, slotRows.length ? 'No matching guests.' : 'No guests in this time slot yet.')));
}

const ORDER = { registered: 0, checked_in: 1, no_show: 2, cancelled: 3 };
const sortForCheckin = (a, b) => ORDER[a.status] - ORDER[b.status] || a.full_name.localeCompare(b.full_name, 'vi');

function Stat(label, value, cls = '') {
  return h('div', { class: `stat ${cls}` }, h('div', { class: 'stat-val' }, String(value)), h('div', { class: 'muted small' }, label));
}

// ===================================================================
//  ADMIN VIEW
// ===================================================================
const TABS = [
  ['overview', 'Overview'], ['list', 'Guest list'], ['staff', 'Staff'], ['log', 'Activity log'], ['settings', 'Settings'],
];

function AdminView() {
  const nav = h('nav', { class: 'tabs', role: 'tablist' }, TABS.map(([k, label]) =>
    h('button', { role: 'tab', 'aria-selected': String(S.tab === k), class: S.tab === k ? 'active' : '',
      onclick: async () => {
        S.tab = k;
        if (k === 'staff') await loadStaff();
        if (k === 'log') await loadLogs();
        render();
      } }, label)));
  const body = { overview: Overview, list: AdminList, staff: StaffAdmin, log: LogView, settings: SettingsView }[S.tab]();
  return h('div', null, TopBar(h('div', { class: 'toolbar' }, DatePicker())), nav, h('main', { class: 'wrap stack' }, body));
}

function Overview() {
  const live = S.rows.filter((r) => r.status !== 'cancelled');
  const totalIn = S.rows.filter((r) => r.status === 'checked_in').length;
  const walkIns = live.filter((r) => r.is_walk_in).length;

  // Giống file Excel: giờ theo cột dọc (hàng), phòng theo hàng ngang (cột)
  const cellBtn = (room, s) => {
    const cell = S.rows.filter((r) => r.room_id === room.id && r.slot_id === s.id);
    const n = activeCount(cell);
    const inN = cell.filter((r) => r.status === 'checked_in').length;
    const m = meetingOf(room.id, s.id);
    const cls = (n === 0 && !m) ? 'zero' : '';
    return h('td', null, h('button', { class: `cell ${cls}`,
      title: `${room.name} · ${s.label}${m ? ' · ' + meetingText(m) : ''}: ${n} guests, ${inN} checked in`,
      onclick: () => { Object.assign(S.filters, { room: String(room.id), slot: String(s.id), status: '', q: '' }); S.tab = 'list'; render(); } },
      m ? h('span', { class: 'cell-title' }, m.title) : null,
      h('span', { class: 'cell-n' }, `${n}`), h('span', { class: 'cell-in' }, `✓ ${inN}`)));
  };
  const table = h('table', { class: 'grid' },
    h('thead', null, h('tr', null, h('th', null, 'Time'),
      S.rooms.map((room) => h('th', null, room.name)))),
    h('tbody', null,
      S.slots.map((s) => h('tr', null,
        h('th', { scope: 'row' }, hhmm(s.start_time)),
        S.rooms.map((room) => cellBtn(room, s)))),
      h('tr', { class: 'total-row' }, h('th', { scope: 'row' }, 'Total'),
        S.rooms.map((room) => h('td', { class: 'num' }, `${activeCount(S.rows.filter((r) => r.room_id === room.id))}`)))));

  return [
    h('div', { class: 'stats' },
      Stat('Guests', live.length),
      Stat('Checked in', `${totalIn} (${live.length ? Math.round(totalIn * 100 / live.length) : 0}%)`),
      Stat('Walk-in', walkIns),
      Stat('Absent', S.rows.filter((r) => attendanceOf(r) === 'Absent').length),
      Stat('Cancelled', S.rows.filter((r) => r.status === 'cancelled').length),
      Stat('Meetings', S.meetings.length)),
    EndOfDayCard(),
    h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('h2', null, `Schedule ${fmtDate(S.date)}`),
        h('span', { class: 'muted small' }, 'Click a cell to view or edit its guests')),
      h('div', { class: 'scroll-x' }, table)),
  ];
}

/** Thẻ "End of day": đánh dấu vắng mặt + tải báo cáo lưu trữ. */
function EndOfDayCard() {
  const pending = S.rows.filter((r) => r.status === 'registered' && !r.is_walk_in && slotEnded(r.event_date, r.slot_id));
  return h('div', { class: 'card eod' },
    h('div', { class: 'eod-text' },
      h('h2', null, 'Attendance record'),
      h('p', { class: 'muted small' },
        'Check-ins are saved with time and staff. After each meeting ends, guests who did not check in count as Absent. ',
        'Use "Mark absentees" to save them as No-show, then download the report to archive.')),
    h('div', { class: 'toolbar wrap-row' },
      h('button', { class: 'btn', disabled: !pending.length, title: pending.length ? null : 'Nobody to mark: no ended meeting has unchecked guests',
        onclick: () => markAbsentees(pending) }, `Mark absentees (${pending.length})`),
      h('button', { class: 'btn primary', onclick: () => exportReport() }, 'Download attendance report (.xlsx)')));
}

async function markAbsentees(list) {
  const ok = await confirmBox(`Mark ${list.length} guests who did not check in as No-show (Absent) for ${fmtDate(S.date)}?\n\n`
    + 'Only meetings that have already ended are included. Walk-ins and checked-in guests are not touched. You can still check someone in later.', 'Mark absent');
  if (!ok) return;
  try {
    await updateIds('attendees', list.map((r) => r.id), { status: 'no_show' }, 'Marking absentees');
    toast(`${list.length} guests marked absent`, 'success');
  } catch (e) { toast(e.message, 'error'); }
  await refresh();
}

/** Báo cáo lưu trữ cả sự kiện: Summary + Attendance + Absent (Excel). */
/** Xuất dữ liệu hiện tại theo đúng bố cục file master (mỗi ngày 1 khối cột) để sửa rồi nhập lại.
 *  Hàng 1: "Day N - dd/mm/yyyy" · Hàng 2: tên phòng · Hàng 4: email người trực · hàng giờ: cuộc họp · bên dưới: "Tên - Công ty". */
async function exportMaster(dates) {
  dates = [...new Set(dates)].sort();
  toast('Preparing Excel…');
  const rows = [], meetings = [];
  try {
    for (const d of dates) {
      const [a, m] = await Promise.all([attendeesOn(d), sb.from('meetings').select('*').eq('event_date', d)]);
      if (a.error || m.error) throw new Error(errMsg(a.error || m.error));
      rows.push(...a.data.filter((r) => r.status !== 'cancelled')); meetings.push(...m.data);
    }
  } catch (e) { return toast(`Could not load data: ${e.message}`, 'error'); }
  const [st, as] = await Promise.all([sb.from('staff').select('*'), sb.from('room_assignments').select('*')]);
  const activeStaff = new Set((st.data || []).filter((x) => x.active && x.role !== 'admin').map((x) => x.email));
  const XLSX = await loadXlsx().catch((e) => { toast(e.message, 'error'); return null; });
  if (!XLSX) return;

  const rooms = [...S.rooms].sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
  const W = rooms.length + 2;                         // cột giờ + các phòng + 1 cột trống ngăn cách
  const allDays = [...new Set([...(S.settings.event_dates || []), ...dates])].sort();
  const guestText = (r) => (r.company && r.company !== r.full_name ? `${r.full_name} - ${r.company}` : r.full_name);
  const cell = new Map();                             // "date|room|slot" -> guests
  for (const r of rows.sort((a, b) => a.created_at.localeCompare(b.created_at))) {
    const k = `${r.event_date}|${r.room_id}|${r.slot_id}`;
    if (!cell.has(k)) cell.set(k, []);
    cell.get(k).push(guestText(r));
  }
  const mMap = new Map(meetings.map((m) => [`${m.event_date}|${m.room_id}|${m.slot_id}`, m]));
  // Mỗi khung giờ chiếm (số khách nhiều nhất trong mọi phòng/ngày + 2) dòng, giống file gốc
  const height = (slotId) => Math.max(0, ...dates.flatMap((d) => rooms.map((r) => (cell.get(`${d}|${r.id}|${slotId}`) || []).length))) + 2;

  const aoa = [];
  const put = (r, c, v) => { while (aoa.length <= r) aoa.push([]); aoa[r][c] = v; };
  const merges = [];
  dates.forEach((d, bi) => {
    const c0 = bi * W;                                // cột giờ của khối
    put(0, c0 + 1, `Day ${allDays.indexOf(d) + 1} - ${fmtDate(d)}`);
    merges.push({ s: { r: 0, c: c0 + 1 }, e: { r: 0, c: c0 + rooms.length } });
    rooms.forEach((room, i) => {
      // Tiêu đề phải dạng "Room N" (N = số phòng) để nhập lại đúng phòng
      const m = room.name.match(/^room\s*(\d+)/i);
      put(1, c0 + 1 + i, m && Number(m[1]) === room.id ? room.name : `Room ${room.id}`);
      const emails = (as.data || []).filter((x) => x.room_id === room.id && (!x.event_date || x.event_date === d) && activeStaff.has(x.email)).map((x) => x.email);
      put(3, c0 + 1 + i, emails.join(', '));
    });
    put(3, c0, 'Room staff (email)');
    let r0 = 5;
    for (const sl of S.slots) {
      put(r0, c0, hhmm(sl.start_time));
      rooms.forEach((room, i) => {
        const m = mMap.get(`${d}|${room.id}|${sl.id}`);
        if (m) put(r0, c0 + 1 + i, m.host ? `${m.title} - ${m.host}` : m.title);
        (cell.get(`${d}|${room.id}|${sl.id}`) || []).forEach((g, k) => put(r0 + 1 + k, c0 + 1 + i, g));
      });
      r0 += height(sl.id);
    }
  });
  for (const row of aoa) for (let i = 0; i < row.length; i++) if (row[i] === undefined) row[i] = '';
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws['!merges'] = merges;
  ws['!cols'] = dates.flatMap(() => [{ wch: 10 }, ...rooms.map(() => ({ wch: 28 })), { wch: 3 }]);
  ws['!freeze'] = { xSplit: 0, ySplit: 2 };
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Schedule');
  const safe = norm(S.settings.event_name || 'event').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-') || 'event';
  const tag = dates.length === 1 ? dates[0] : `${dates[0]}_to_${dates[dates.length - 1]}`;
  XLSX.writeFile(wb, `${safe}-master-${tag}.xlsx`);
  toast(`Downloaded ${rows.length} guests, ${meetings.length} meetings. Edit it, then upload with Import Excel/CSV.`, 'success');
}

async function exportReport() {
  const dates = [...new Set([...(S.settings.event_dates || []), S.date])].sort();
  toast('Preparing report…');
  let rows = [], meetings = [];
  try {
    for (const d of dates) {
      const [a, m] = await Promise.all([attendeesOn(d), sb.from('meetings').select('*').eq('event_date', d)]);
      if (a.error || m.error) throw new Error(errMsg(a.error || m.error));
      rows.push(...a.data); meetings.push(...m.data);
    }
  } catch (e) { return toast(`Could not load data: ${e.message}`, 'error'); }
  const XLSX = await loadXlsx().catch((e) => { toast(e.message, 'error'); return null; });
  if (!XLSX) return;

  const mKey = (d, room, slot) => `${d}|${room}|${slot}`;
  const mMap = new Map(meetings.map((m) => [mKey(m.event_date, m.room_id, m.slot_id), m]));
  const roomOrder = (id) => S.rooms.find((x) => x.id === id)?.sort_order ?? id;
  const slotStart = (id) => hhmm(slotById(id)?.start_time) || '';
  const sortRows = (a, b) => a.event_date.localeCompare(b.event_date) || slotStart(a.slot_id).localeCompare(slotStart(b.slot_id))
    || roomOrder(a.room_id) - roomOrder(b.room_id) || a.full_name.localeCompare(b.full_name);
  rows.sort(sortRows);

  const guestRow = (r) => {
    const m = mMap.get(mKey(r.event_date, r.room_id, r.slot_id));
    return [fmtDate(r.event_date), slotStart(r.slot_id), roomName(r.room_id), m?.title ?? '', m?.host ?? '',
      r.full_name, r.company ?? '', attendanceOf(r), r.is_walk_in ? 'Yes' : '',
      r.checked_in_at ? fmtTime(r.checked_in_at) : '', r.checked_in_by ?? '', r.phone ?? '', r.email ?? '', r.note ?? ''];
  };
  const GUEST_HEAD = ['Date', 'Time', 'Room', 'Meeting', 'Host', 'Guest', 'Company', 'Attendance', 'Walk-in',
    'Check-in time', 'Checked in by', 'Phone', 'Email', 'Note'];

  // Summary: by day, then by meeting
  const count = (list) => {
    const c = { reg: 0, att: 0, abs: 0, pend: 0, walk: 0, canc: 0 };
    for (const r of list) {
      const a = attendanceOf(r);
      if (a === 'Cancelled') { c.canc++; continue; }
      c.reg++;
      if (a === 'Attended') c.att++; else if (a === 'Absent') c.abs++; else c.pend++;
      if (r.is_walk_in) c.walk++;
    }
    c.rate = c.att + c.abs ? c.att / (c.att + c.abs) : '';
    return c;
  };
  const line = (c) => [c.reg, c.att, c.abs, c.pend, c.walk, c.canc, c.rate];
  const summary = [[`${S.settings.event_name} — attendance report`], [`Generated ${fmtDateTime(new Date().toISOString())} by ${S.me.email}`], [],
    ['By day'], ['Date', 'Guests', 'Attended', 'Absent', 'Not checked in', 'Walk-ins', 'Cancelled', 'Attendance rate']];
  const pctCells = [];
  for (const d of dates) {
    const c = count(rows.filter((r) => r.event_date === d));
    if (!c.reg && !c.canc) continue;
    summary.push([fmtDate(d), ...line(c)]); pctCells.push([summary.length - 1, 7]);
  }
  const all = count(rows);
  summary.push(['Total', ...line(all)]); pctCells.push([summary.length - 1, 7]);
  summary.push([], ['By meeting'], ['Date', 'Time', 'Room', 'Meeting', 'Host', 'Guests', 'Attended', 'Absent', 'Not checked in', 'Walk-ins', 'Cancelled', 'Attendance rate']);
  const cells = new Map();
  for (const r of rows) { const k = mKey(r.event_date, r.room_id, r.slot_id); if (!cells.has(k)) cells.set(k, []); cells.get(k).push(r); }
  for (const m of meetings) { const k = mKey(m.event_date, m.room_id, m.slot_id); if (!cells.has(k)) cells.set(k, []); }
  const keys = [...cells.keys()].map((k) => k.split('|')).sort((a, b) => a[0].localeCompare(b[0])
    || slotStart(Number(a[2])).localeCompare(slotStart(Number(b[2]))) || roomOrder(Number(a[1])) - roomOrder(Number(b[1])));
  for (const [d, room, slot] of keys) {
    const m = mMap.get(mKey(d, room, slot));
    summary.push([fmtDate(d), slotStart(Number(slot)), roomName(Number(room)), m?.title ?? '', m?.host ?? '', ...line(count(cells.get(mKey(d, room, slot))))]);
    pctCells.push([summary.length - 1, 11]);
  }

  const wb = XLSX.utils.book_new();
  const sheet = (aoa, widths) => { const ws = XLSX.utils.aoa_to_sheet(aoa); ws['!cols'] = widths.map((w) => ({ wch: w })); return ws; };
  const ws1 = sheet(summary, [12, 8, 10, 22, 14, 8, 9, 8, 14, 9, 10, 15]);
  for (const [r, c] of pctCells) { const cell = ws1[XLSX.utils.encode_cell({ r, c })]; if (cell && typeof cell.v === 'number') cell.z = '0%'; }
  XLSX.utils.book_append_sheet(wb, ws1, 'Summary');
  const widths = [12, 7, 10, 20, 14, 26, 22, 14, 8, 12, 24, 14, 24, 24];
  const att = sheet([GUEST_HEAD, ...rows.map(guestRow)], widths);
  att['!autofilter'] = { ref: `A1:N${rows.length + 1}` };
  XLSX.utils.book_append_sheet(wb, att, 'Attendance');
  const absent = rows.filter((r) => attendanceOf(r) === 'Absent');
  XLSX.utils.book_append_sheet(wb, sheet([GUEST_HEAD, ...absent.map(guestRow)], widths), 'Absent');
  const safe = norm(S.settings.event_name || 'event').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-') || 'event';
  XLSX.writeFile(wb, `${safe}-attendance-${todayStr()}.xlsx`);
  toast(`Report downloaded: ${all.att} attended, ${all.abs} absent, ${all.pend} not checked in yet`, 'success');
}

function filteredAdminRows() {
  const { room, slot, status, q } = S.filters;
  const nq = norm(q);
  return S.rows.filter((r) =>
    (!room || r.room_id === Number(room)) &&
    (!slot || r.slot_id === Number(slot)) &&
    (!status || r.status === status) &&
    (!nq || norm(`${r.full_name} ${r.phone} ${r.company} ${r.email} ${r.note}`).includes(nq)))
    .sort((a, b) => a.room_id - b.room_id || a.slot_id - b.slot_id || sortForCheckin(a, b));
}

function AdminList() {
  const F = S.filters;
  const sel = (id, key, label, opts) => h('select', { id, 'aria-label': label, value: F[key],
    onchange: (e) => { F[key] = e.target.value; render(); } },
    h('option', { value: '' }, label), opts);
  const rows = filteredAdminRows();
  const showPlace = !(F.room && F.slot);

  return [
    h('div', { class: 'toolbar wrap-row' },
      h('input', { id: 'admin-q', type: 'search', placeholder: 'Search name, phone, company…', value: F.q,
        oninput: (e) => { F.q = e.target.value; render(); } }),
      sel('f-room', 'room', 'All rooms', S.rooms.map((r) => h('option', { value: r.id }, r.name))),
      sel('f-slot', 'slot', 'All time slots', S.slots.map((s) => h('option', { value: s.id }, s.label))),
      sel('f-status', 'status', 'All statuses', Object.entries(STATUS).map(([k, v]) => h('option', { value: k }, v.label))),
      (F.room || F.slot || F.status || F.q) ? h('button', { class: 'btn ghost', onclick: () => {
        Object.assign(F, { room: '', slot: '', status: '', q: '' }); render(); } }, 'Clear filters') : null,
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn', onclick: () => importFile() }, 'Import Excel/CSV'),
      h('button', { class: 'btn', onclick: () => exportCsv(rows) }, 'Export CSV'),
      h('button', { class: 'btn', onclick: () => exportReport() }, 'Attendance report'),
      h('button', { class: 'btn', title: 'Download the current schedule in the master layout, edit it, then import it back',
        onclick: () => exportMaster([S.date]) }, 'Download this day (master Excel)'),
      h('button', { class: 'btn primary', onclick: () => editAttendee({
        room_id: Number(F.room) || S.rooms[0]?.id, slot_id: Number(F.slot) || S.slots[0]?.id, event_date: S.date }) }, '+ Add guest')),
    F.room && F.slot ? h('div', { class: 'room-head' },
      h('h2', null, `${roomName(Number(F.room))} · ${slotLabel(Number(F.slot))}`),
      meetingOf(Number(F.room), Number(F.slot)) ? h('span', { class: 'meeting-tag' }, meetingText(meetingOf(Number(F.room), Number(F.slot)))) : null,
      h('span', { class: 'muted' }, `${activeCount(rows)} guests`),
      h('button', { class: 'btn small ghost', onclick: () => editMeeting(Number(F.room), Number(F.slot)) },
        meetingOf(Number(F.room), Number(F.slot)) ? 'Edit meeting' : '+ Name this meeting')) : null,
    h('p', { class: 'muted small' }, `${rows.length} results`),
    rows.length ? h('ul', { class: `att-list ${showPlace ? 'wide' : ''}` }, rows.map((r) => AttendeeRow(r, { showPlace })))
      : h('div', { class: 'card empty' }, 'No matching guests.'),
  ];
}

// ---------- Nhân sự ----------
async function loadStaff() {
  const [st, as] = await Promise.all([
    sb.from('staff').select('*').order('role').order('email'),
    sb.from('room_assignments').select('*').order('room_id'),
  ]);
  if (st.error || as.error) return toast(errMsg(st.error || as.error), 'error');
  S.staffList = st.data; S.assignments = as.data;
}

async function staffMutate(promise, okMsg) {
  const { error } = await promise;
  if (error) { toast(errMsg(error), 'error'); return false; }
  if (okMsg) toast(okMsg, 'success');
  await loadStaff();
  // nếu admin sửa chính mình thì nạp lại quyền
  const { data: me } = await sb.rpc('get_me');
  if (me) S.me = me; else return location.reload();
  render();
  return true;
}

function StaffAdmin() {
  const dates = [...(S.settings.event_dates || [])].sort();
  const addForm = h('form', { class: 'toolbar wrap-row', onsubmit: async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const email = fd.get('email').trim().toLowerCase();
    if (!email) return;
    const ok = await staffMutate(sb.from('staff').insert({ email, full_name: fd.get('full_name').trim() || null, role: fd.get('role') }),
      `Added ${email}`);
    if (ok && fd.get('room')) {
      await staffMutate(sb.from('room_assignments').insert({ email, room_id: Number(fd.get('room')), event_date: null }));
    }
  } },
    h('input', { name: 'email', type: 'email', required: true, placeholder: 'email@congty.com', 'aria-label': 'Email' }),
    h('input', { name: 'full_name', placeholder: 'Name', 'aria-label': 'Name' }),
    h('select', { name: 'role', 'aria-label': 'Role' }, h('option', { value: 'staff' }, 'Room staff'), h('option', { value: 'admin' }, 'Admin')),
    h('select', { name: 'room', 'aria-label': 'Room' }, h('option', { value: '' }, '— Assign later —'),
      S.rooms.map((r) => h('option', { value: r.id }, `${r.name} (all days)`))),
    h('button', { class: 'btn primary', type: 'submit' }, '+ Add staff'));

  // Phòng nào chưa có người trực trong ngày đang xem
  const covered = new Set(S.assignments.filter((a) => !a.event_date || a.event_date === S.date)
    .filter((a) => S.staffList.find((s) => s.email === a.email)?.active).map((a) => a.room_id));
  const uncovered = S.rooms.filter((r) => !covered.has(r.id));

  const rows = S.staffList.map((s) => {
    const mine = S.assignments.filter((a) => a.email === s.email);
    const roomSel = h('select', { 'aria-label': 'Room' }, S.rooms.map((r) => h('option', { value: r.id }, r.name)));
    const dateSel = h('select', { 'aria-label': 'Date' }, h('option', { value: '' }, 'All days'),
      dates.map((d) => h('option', { value: d }, fmtDate(d))));
    return h('li', { class: `staff-row ${s.active ? '' : 'inactive'}` },
      h('div', { class: 'staff-main' },
        h('div', null, h('strong', null, s.full_name || s.email), ' ',
          h('span', { class: `badge ${s.role === 'admin' ? 'st-in' : 'st-reg'}` }, s.role === 'admin' ? 'Admin' : 'Room staff'),
          s.active ? null : h('span', { class: 'badge st-cx' }, 'Locked')),
        h('div', { class: 'muted small' }, s.email),
        s.role === 'admin' ? h('div', { class: 'muted small' }, 'Can see everything') :
        h('div', { class: 'chips' }, mine.length ? mine.map((a) => h('span', { class: 'chip' },
          `${roomName(a.room_id)} · ${a.event_date ? fmtDate(a.event_date) : 'all days'}`,
          h('button', { class: 'chip-x', 'aria-label': 'Remove assignment', onclick: () =>
            staffMutate(sb.from('room_assignments').delete().eq('id', a.id), 'Assignment removed') }, '×')))
          : h('span', { class: 'muted small' }, 'No room assigned'))),
      h('div', { class: 'staff-actions' },
        s.role === 'admin' ? null : h('div', { class: 'toolbar' }, roomSel, dateSel,
          h('button', { class: 'btn small', onclick: () => staffMutate(
            sb.from('room_assignments').insert({ email: s.email, room_id: Number(roomSel.value), event_date: dateSel.value || null }),
            'Assigned') }, 'Assign')),
        h('div', { class: 'toolbar' },
          s.email === S.me.email ? null : h('button', { class: 'btn small ghost', onclick: () =>
            staffMutate(sb.from('staff').update({ active: !s.active }).eq('email', s.email), s.active ? 'Locked' : 'Unlocked') },
            s.active ? 'Lock' : 'Unlock'),
          s.email === S.me.email ? null : h('button', { class: 'btn small ghost danger-text', onclick: async () => {
            if (await confirmBox(`Remove ${s.email} from the staff list?`, 'Remove', true))
              staffMutate(sb.from('staff').delete().eq('email', s.email), 'Removed');
          } }, 'Remove'))));
  });

  return [
    h('div', { class: 'card stack' }, h('h2', null, 'Add staff'),
      h('p', { class: 'muted small' }, 'Staff sign in with exactly this email. They only see guests in the rooms assigned to them.'),
      addForm),
    uncovered.length ? h('div', { class: 'card warn' },
      `No staff assigned on ${fmtDate(S.date)} for: ${uncovered.map((r) => r.name).join(', ')}`) : null,
    h('ul', { class: 'staff-list' }, rows),
  ];
}

// ---------- Nhật ký ----------
async function loadLogs() {
  const { data, error } = await sb.from('attendee_log').select('*').order('changed_at', { ascending: false }).limit(300);
  if (error) return toast(errMsg(error), 'error');
  S.logs = data;
}

const LOG_FIELDS = { full_name: 'Name', phone: 'Phone', email: 'Email', company: 'Company', note: 'Note',
  status: 'Status', room_id: 'Room', slot_id: 'Time slot', event_date: 'Date', is_walk_in: 'Walk-in' };
const logVal = (k, v) => v == null || v === '' ? '∅'
  : k === 'status' ? STATUS[v]?.label ?? v : k === 'room_id' ? roomName(v) : k === 'slot_id' ? slotLabel(v)
  : k === 'is_walk_in' ? (v ? 'yes' : 'no') : String(v);

function LogView() {
  if (!S.logs.length) return h('div', { class: 'card empty' }, 'No changes yet.');
  return h('ul', { class: 'log-list' }, S.logs.map((l) => {
    const d = l.new_data || l.old_data || {};
    let detail;
    if (l.action === 'update') {
      const ch = Object.keys(LOG_FIELDS).filter((k) => JSON.stringify(l.old_data?.[k]) !== JSON.stringify(l.new_data?.[k]));
      detail = ch.map((k) => `${LOG_FIELDS[k]}: ${logVal(k, l.old_data[k])} → ${logVal(k, l.new_data[k])}`).join('; ');
    } else {
      detail = `${roomName(d.room_id)} · ${hhmm(slotById(d.slot_id)?.start_time)} · ${d.event_date ? fmtDate(d.event_date) : ''}`;
    }
    const verb = { insert: 'Added', update: 'Edited', delete: 'Deleted' }[l.action];
    return h('li', null,
      h('span', { class: 'muted small log-time' }, fmtDateTime(l.changed_at)),
      h('span', { class: `badge log-${l.action}` }, verb),
      h('strong', null, d.full_name ?? '—'),
      h('span', { class: 'small' }, detail),
      h('span', { class: 'muted small' }, l.changed_by ?? 'system'));
  }));
}

// ---------- Cài đặt ----------
function SettingsView() {
  const st = S.settings;
  const general = h('form', { class: 'grid-form', onsubmit: async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const { error } = await sb.from('settings').update({
      event_name: fd.get('event_name').trim() || 'Event',
    }).eq('id', true);
    if (error) return toast(errMsg(error), 'error');
    await reloadConfig('Settings saved');
  } },
    h('label', { class: 'field' }, 'Event name', h('input', { name: 'event_name', value: st.event_name })),
    h('div', { class: 'field wide' }, h('button', { class: 'btn primary', type: 'submit' }, 'Save')));

  const saveDates = async (arr) => {
    const { error } = await sb.from('settings').update({ event_dates: [...new Set(arr)].sort() }).eq('id', true);
    if (error) return toast(errMsg(error), 'error');
    await reloadConfig('Dates updated');
  };
  const newDate = h('input', { type: 'date', 'aria-label': 'New date' });
  const dates = h('div', { class: 'stack' },
    h('div', { class: 'chips' }, (st.event_dates || []).length
      ? [...st.event_dates].sort().map((d) => h('span', { class: 'chip' }, fmtDate(d),
          h('button', { class: 'chip-x', 'aria-label': `Remove ${fmtDate(d)}`, onclick: () => saveDates(st.event_dates.filter((x) => x !== d)) }, '×')))
      : h('span', { class: 'muted small' }, 'None yet — any date can be picked')),
    h('div', { class: 'toolbar' }, newDate,
      h('button', { class: 'btn', onclick: () => newDate.value && saveDates([...(st.event_dates || []), newDate.value]) }, '+ Add date')));

  const rooms = h('form', { class: 'grid-form', onsubmit: async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const upd = S.rooms.map((r) => ({ id: r.id, name: fd.get(`room-${r.id}`).trim() || r.name, sort_order: r.sort_order }));
    const { error } = await sb.from('rooms').upsert(upd);
    if (error) return toast(errMsg(error), 'error');
    await reloadConfig('Rooms saved');
  } },
    S.rooms.map((r) => h('div', { class: 'field room-edit' }, `Room #${r.id}`,
      h('div', { class: 'toolbar' },
        h('input', { name: `room-${r.id}`, value: r.name, 'aria-label': 'Room name' }),
        h('button', { type: 'button', class: 'icon-btn', 'aria-label': `Delete ${r.name}`, title: 'Delete room', onclick: async () => {
          if (!(await confirmBox(`Delete ${r.name}? Only possible while the room has no guests.`, 'Delete', true))) return;
          const { error } = await sb.from('rooms').delete().eq('id', r.id);
          if (error) return toast(/foreign key|violates/i.test(error.message) ? 'This room still has guests and cannot be deleted.' : errMsg(error), 'error');
          await reloadConfig(`Deleted ${r.name}`);
        } }, '✕')))),
    h('div', { class: 'field wide' }, h('button', { class: 'btn primary', type: 'submit' }, 'Save rooms')));

  const slots = h('form', { class: 'stack', onsubmit: async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const upd = S.slots.map((s) => {
      const start = fd.get(`s-${s.id}-start`), end = fd.get(`s-${s.id}-end`);
      return { id: s.id, start_time: start, end_time: end, label: `${start} – ${end}` };
    });
    const { error } = await sb.from('time_slots').upsert(upd);
    if (error) return toast(errMsg(error), 'error');
    await reloadConfig('Time slots saved');
  } },
    S.slots.map((s) => h('div', { class: 'toolbar' }, h('span', { class: 'slot-idx' }, `#${s.id}`),
      h('input', { type: 'time', name: `s-${s.id}-start`, value: hhmm(s.start_time), 'aria-label': 'Start' }), '→',
      h('input', { type: 'time', name: `s-${s.id}-end`, value: hhmm(s.end_time), 'aria-label': 'End' }))),
    h('div', null, h('button', { class: 'btn primary', type: 'submit' }, 'Save time slots')));

  return [
    h('div', { class: 'card stack' }, h('h2', null, 'General'), general),
    h('div', { class: 'card stack' }, h('h2', null, 'Event dates'), dates),
    h('div', { class: 'card stack' }, h('h2', null, 'Rooms'), rooms),
    h('div', { class: 'card stack' }, h('h2', null, 'Time slots'), slots),
  ];
}

function editMeeting(roomId, slotId) {
  const m = meetingOf(roomId, slotId);
  const form = h('div', { class: 'grid-form' },
    h('label', { class: 'field' }, 'Meeting (e.g. GMD 1)', h('input', { name: 'title', value: m?.title ?? '' })),
    h('label', { class: 'field' }, 'Host', h('input', { name: 'host', value: m?.host ?? '' })));
  const save = async () => {
    const title = form.querySelector('[name=title]').value.trim();
    const host = form.querySelector('[name=host]').value.trim() || null;
    let res;
    if (!title) res = m ? await sb.from('meetings').delete().eq('id', m.id) : { error: null };
    else if (m) res = await sb.from('meetings').update({ title, host }).eq('id', m.id);
    else res = await sb.from('meetings').insert({ event_date: S.date, room_id: roomId, slot_id: slotId, title, host });
    if (res.error) return toast(errMsg(res.error), 'error');
    close(); toast('Meeting saved', 'success'); await refresh();
  };
  const close = openModal(`${roomName(roomId)} · ${slotLabel(slotId)}`, form, [
    h('button', { type: 'button', class: 'btn', onclick: () => close() }, 'Close'),
    h('button', { type: 'submit', class: 'btn primary', onclick: save }, 'Save')]);
}

async function reloadConfig(msg) {
  const [rooms, slots, settings] = await Promise.all([
    sb.from('rooms').select('*').order('sort_order'),
    sb.from('time_slots').select('*').order('start_time'),
    sb.from('settings').select('*').single(),
  ]);
  S.rooms = rooms.data ?? S.rooms; S.slots = slots.data ?? S.slots; S.settings = settings.data ?? S.settings;
  toast(msg, 'success');
  render();
}

// ===================================================================
//  CSV import / export
// ===================================================================
function parseCsv(text) {
  text = text.replace(/^﻿/, '');
  const firstLine = text.split(/\r?\n/, 1)[0];
  const delim = (firstLine.match(/;/g) || []).length > (firstLine.match(/,/g) || []).length ? ';' : ',';
  const rows = []; let row = []; let cur = ''; let inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"' && text[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') inQ = false;
      else cur += c;
    } else if (c === '"') inQ = true;
    else if (c === delim) { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cur); cur = '';
      if (row.some((x) => x.trim() !== '')) rows.push(row);
      row = [];
    } else cur += c;
  }
  row.push(cur);
  if (row.some((x) => x.trim() !== '')) rows.push(row);
  return rows;
}

const csvCell = (v) => { const s = v == null ? '' : String(v); return /[",;\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
function downloadCsv(filename, rows) {
  const blob = new Blob(['﻿' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = h('a', { href: URL.createObjectURL(blob), download: filename });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

const CSV_HEADER = ['date', 'room', 'slot', 'full_name', 'phone', 'email', 'company', 'note'];

function exportCsv(rows) {
  downloadCsv(`guests-${S.date}.csv`, [
    [...CSV_HEADER, 'attendance', 'walk_in', 'checked_in_at', 'checked_in_by'],
    ...rows.map((r) => [r.event_date, roomName(r.room_id), hhmm(slotById(r.slot_id)?.start_time), r.full_name, r.phone, r.email,
      r.company, r.note, attendanceOf(r), r.is_walk_in ? 'x' : '', r.checked_in_at ? fmtDateTime(r.checked_in_at) : '', r.checked_in_by ?? '']),
  ]);
}

function matchRoom(v) {
  const s = norm(v).trim();
  if (!s) return null;
  const byName = S.rooms.find((r) => norm(r.name) === s);
  if (byName) return byName.id;
  const num = Number(s.replace(/\D/g, ''));
  return S.rooms.find((r) => r.id === num)?.id ?? null;
}
function matchSlot(v) {
  const s = norm(v).trim();
  if (!s) return null;
  const m = s.match(/^(\d{1,2})(?:[:h.](\d{2})?)?/);
  if (!m) return null;
  const key = `${m[1].padStart(2, '0')}:${m[2] ?? '00'}`;
  return S.slots.find((x) => hhmm(x.start_time) === key)?.id
    ?? (Number(s) >= 1 && Number(s) <= S.slots.length && !s.includes(':') && !s.includes('h') ? S.slots[Number(s) - 1].id : null);
}
function matchDate(v) {
  const s = (v || '').trim();
  if (!s) return S.date;
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/); // dd/mm/yyyy
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return null;
}

// ---------- Excel (.xlsx) ----------
// Thư viện SheetJS chỉ tải khi admin mở chức năng nhập file.
let xlsxLib = null;
function loadXlsx() {
  if (!xlsxLib) {
    xlsxLib = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js';
      s.onload = () => resolve(window.XLSX);
      s.onerror = () => { xlsxLib = null; reject(new Error('Could not load the Excel reader. Check your connection.')); };
      document.head.append(s);
    });
  }
  return xlsxLib;
}

/** Giá trị ô Excel -> chuỗi. Ô ngày -> yyyy-mm-dd, ô giờ -> HH:MM. */
function cellStr(v) {
  if (v == null) return '';
  if (v instanceof Date) {
    const d = new Date(Math.round(v.getTime() / 60000) * 60000); // làm tròn phút (SheetJS lệch vài giây)
    if (d.getFullYear() < 1901) return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    return d.toLocaleDateString('sv');
  }
  if (typeof v === 'number' && v > 0 && v < 1) { // giờ lưu dạng phân số ngày
    const m = Math.round(v * 1440);
    return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  }
  return String(v).trim();
}

const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;

/** Định dạng "mỗi phòng 1 sheet": ô Tên phòng / Người trực (email) / Tên người trực / Ngày + bảng khách. */
function parseRoomSheet(sheetName, rows) {
  const errors = [];
  const meta = { name: '', emails: [], staffName: '', date: '' };
  let headerIdx = -1;
  for (let i = 0; i < Math.min(rows.length, 30); i++) {
    const label = norm(cellStr(rows[i][0])).replace(/[()]/g, ' ').replace(/\s+/g, ' ').trim();
    const val = cellStr(rows[i][1]);
    if (label.startsWith('ten phong') || label.startsWith('room name')) meta.name = val;
    else if (label.startsWith('ten nguoi truc') || label.startsWith('staff name')) meta.staffName = val;
    else if (label.startsWith('nguoi truc') || label.startsWith('staff email') || label.startsWith('room staff')) meta.emails = val.split(/[,;\s]+/).map((x) => x.toLowerCase()).filter(Boolean);
    else if (label.startsWith('ngay') || label.startsWith('date')) meta.date = val;
    if (rows[i].some((c) => ['ho ten', 'full name'].includes(norm(cellStr(c))))) { headerIdx = i; break; }
  }
  if (headerIdx < 0) return null; // không phải sheet phòng

  const where = `Sheet "${sheetName}"`;
  const room_id = matchRoom(sheetName) ?? matchRoom(meta.name);
  if (!room_id) { errors.push(`${where}: cannot tell which room this is (name the sheet P1…P${S.rooms.length})`); return { errors, guests: [], room: null }; }
  const date = matchDate(meta.date);
  if (!date) errors.push(`${where}: invalid date "${meta.date}" (use dd/mm/yyyy)`);
  const badEmails = meta.emails.filter((e) => !EMAIL_RE.test(e));
  if (badEmails.length) errors.push(`${where}: invalid staff email: ${badEmails.join(', ')}`);

  const head = rows[headerIdx].map((c) => norm(cellStr(c)));
  const col = (...names) => head.findIndex((x) => names.includes(x));
  const idx = { slot: col('khung gio', 'gio', 'thoi gian', 'time slot', 'time'), name: col('ho ten', 'full name'), phone: col('sdt', 'so dien thoai', 'dien thoai', 'phone'),
    email: col('email'), company: col('cong ty', 'company', 'company / fund', 'fund'), note: col('ghi chu', 'note', 'notes') };
  const get = (r, i) => (i >= 0 ? cellStr(r[i]) : '');
  const guests = [];
  let lastSlot = '';
  rows.slice(headerIdx + 1).forEach((r, n) => {
    const slotText = get(r, idx.slot) || lastSlot; // ô khung giờ gộp/để trống -> lấy khung phía trên
    lastSlot = slotText;
    const name = get(r, idx.name);
    if (!name) return; // dòng trống
    const slot_id = matchSlot(slotText);
    if (!slot_id) { errors.push(`${where} row ${headerIdx + n + 2}: unknown time slot "${slotText}"`); return; }
    if (date) guests.push({ event_date: date, room_id, slot_id, full_name: name, phone: get(r, idx.phone) || null,
      email: get(r, idx.email) || null, company: get(r, idx.company) || null, note: get(r, idx.note) || null });
  });
  return { errors, guests, room: { room_id, sheetName, name: meta.name, emails: meta.emails.filter((e) => EMAIL_RE.test(e)),
    staffName: meta.staffName, date: meta.date ? date : null, count: guests.length } };
}

/** Định dạng "1 bảng phẳng": cột phong, khung_gio, ho_ten, ... (CSV hoặc 1 sheet Excel). */
function parseFlatRows(rows, label) {
  const head = rows[0].map((x) => norm(cellStr(x)).replace(/\s+/g, '_'));
  const col = (...names) => head.findIndex((x) => names.includes(x));
  const idx = {
    date: col('ngay', 'date', 'event_date'), room: col('phong', 'room', 'room_id'),
    slot: col('khung_gio', 'khung', 'gio', 'slot', 'time'), name: col('ho_ten', 'ten', 'name', 'full_name', 'ho_va_ten'),
    phone: col('sdt', 'so_dien_thoai', 'phone', 'dien_thoai'), email: col('email'),
    company: col('cong_ty', 'company'), note: col('ghi_chu', 'note'),
  };
  if (idx.room < 0 || idx.slot < 0 || idx.name < 0) return null;
  const get = (r, i) => (i >= 0 ? cellStr(r[i]) : '');
  const errors = [], guests = [];
  rows.slice(1).forEach((r, n) => {
    if (!r.some((c) => cellStr(c))) return;
    const rec = {
      event_date: matchDate(get(r, idx.date)), room_id: matchRoom(get(r, idx.room)), slot_id: matchSlot(get(r, idx.slot)),
      full_name: get(r, idx.name), phone: get(r, idx.phone) || null, email: get(r, idx.email) || null,
      company: get(r, idx.company) || null, note: get(r, idx.note) || null,
    };
    const bad = [!rec.full_name && 'missing name', !rec.room_id && `room "${get(r, idx.room)}"`,
      !rec.slot_id && `time slot "${get(r, idx.slot)}"`, !rec.event_date && `date "${get(r, idx.date)}"`].filter(Boolean);
    if (bad.length) errors.push(`${label} row ${n + 2}: ${bad.join(', ')}`); else guests.push(rec);
  });
  return { errors, guests, room: null };
}

/** Định dạng "master": hàng tiêu đề "Room 6 (60) | Room 5 (40) …", mỗi khối cột = 1 ngày,
 *  cột bên trái mỗi khối là giờ. Ô ở hàng giờ = tên cuộc họp ("GMD 1 - VY"), các dòng dưới = khách. */
const colLetter = (n) => { let s = ''; for (n++; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };
const ROOM_HEAD_RE = /^(room|phong)\s*(\d+)\s*(?:\((\d+)\))?/;
const TIME_RE = /^\d{1,2}:\d{2}$/;

function splitGuest(text) {
  const t = text.replace(/\s+/g, ' ').trim();
  const m = t.match(/^(.*\S)(?:\s+-\s*|\s*-\s+)(\S.*)$/); // tách ở dấu " - " cuối cùng
  if (m && !/^\d+\s*attendees?$/i.test(m[2])) return { full_name: m[1].trim(), company: m[2].trim() };
  if (m) return { full_name: t, company: m[1].trim() };            // "KTX - 1 attendee"
  const g = t.match(/^(.*?)\s*\(\d+\s*attendees?\)$/i);           // "Comgest (2 attendees)"
  return { full_name: t, company: g ? g[1].trim() : null };
}
function splitMeeting(text) {
  const t = text.replace(/\s+/g, ' ').trim();
  const m = t.match(/^(.*\S)\s+-\s+(\S.*)$/);
  return m ? { title: m[1].trim(), host: m[2].trim() } : { title: t, host: null };
}
function findDateIn(text) {
  const m = (text || '').match(/(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})|(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (!m) return null;
  return m[1] ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : `${m[4]}-${m[5].padStart(2, '0')}-${m[6].padStart(2, '0')}`;
}

function parseMasterGrid(sheetName, rows) {
  const hr = rows.findIndex((r, i) => i < 40 && r.filter((c) => ROOM_HEAD_RE.test(norm(cellStr(c)))).length >= 2);
  if (hr < 0) return null;
  // Nhóm các cột phòng liền nhau thành khối (mỗi khối = 1 ngày)
  const blocks = [];
  rows[hr].forEach((c, col) => {
    const m = norm(cellStr(c)).match(ROOM_HEAD_RE);
    if (!m) return;
    let b = blocks[blocks.length - 1];
    if (!b || col !== b.cols[b.cols.length - 1].col + 1) { b = { index: blocks.length, cols: [] }; blocks.push(b); }
    b.cols.push({ col, room_id: Number(m[2]), capacity: m[3] ? Number(m[3]) : null,
      name: cellStr(c).replace(/\(\s*\d+\s*\)\s*$/, '').trim() });
  });
  const out = { errors: [], guests: [], meetings: [], rooms: [], roomDefs: [], blocks: [] };
  const where = `Sheet "${sheetName}"`;

  for (const b of blocks) {
    const first = b.cols[0].col, last = b.cols[b.cols.length - 1].col;
    const timeCol = first - 1;
    if (timeCol < 0) { out.errors.push(`${where}: block at ${colLetter(first)} has no time column on its left`); continue; }
    // Nhãn ngày: ô (gộp) phía trên hàng tiêu đề
    let label = '';
    for (let r = 0; r < hr && !label; r++) for (let c = timeCol; c <= last && !label; c++) label = cellStr(rows[r][c]);
    const timeRows = [];
    for (let r = hr + 1; r < rows.length; r++) if (TIME_RE.test(cellStr(rows[r][timeCol]))) timeRows.push(r);
    // Dòng email người trực (tuỳ chọn): ô cột giờ ghi "Trực phòng" / "Email" / "Staff", trước khung giờ đầu tiên
    const emails = new Map();
    for (let r = hr + 1; r < (timeRows[0] ?? rows.length); r++) {
      if (!/email|truc|staff|access/.test(norm(cellStr(rows[r][timeCol])))) continue;
      for (const rc of b.cols) {
        const list = cellStr(rows[r][rc.col]).split(/[,;\s]+/).map((x) => x.toLowerCase()).filter(Boolean);
        list.filter((e) => !EMAIL_RE.test(e)).forEach((e) => out.errors.push(`${where} cell ${colLetter(rc.col)}${r + 1}: invalid email "${e}"`));
        emails.set(rc.room_id, [...(emails.get(rc.room_id) || []), ...list.filter((e) => EMAIL_RE.test(e))]);
      }
    }
    const blk = { index: b.index, label, range: `${colLetter(timeCol)}–${colLetter(last)}`, guests: 0, meetings: 0, defaultDate: findDateIn(label) };
    out.blocks.push(blk);
    const counts = new Map();

    timeRows.forEach((tr, k) => {
      const end = timeRows[k + 1] ?? rows.length;
      const time = cellStr(rows[tr][timeCol]);
      const slot_id = matchSlot(time);
      for (const rc of b.cols) {
        const titleText = cellStr(rows[tr][rc.col]);
        const names = [];
        for (let r = tr + 1; r < end; r++) {
          const v = cellStr(rows[r][rc.col]);
          if (v && !/^\d+$/.test(v)) names.push(v);
        }
        if (!titleText && !names.length) continue;
        if (!slot_id) { out.errors.push(`${where} ${colLetter(rc.col)}${tr + 1}: time ${time} is not a time slot in Settings → skipped ${names.length} guests`); continue; }
        if (titleText) { out.meetings.push({ _block: b.index, room_id: rc.room_id, slot_id, ...splitMeeting(titleText) }); blk.meetings++; }
        for (const n of names) {
          out.guests.push({ _block: b.index, room_id: rc.room_id, slot_id, ...splitGuest(n), phone: null, email: null, note: null });
          blk.guests++; counts.set(rc.room_id, (counts.get(rc.room_id) || 0) + 1);
        }
      }
    });
    for (const rc of b.cols) {
      out.rooms.push({ _block: b.index, room_id: rc.room_id, sheetName: `${sheetName} ${blk.range}`, name: rc.name,
        emails: emails.get(rc.room_id) || [], staffName: '', date: null, count: counts.get(rc.room_id) || 0 });
    }
    b.cols.forEach((rc, i) => {
      if (!out.roomDefs.some((d) => d.id === rc.room_id)) out.roomDefs.push({ id: rc.room_id, name: rc.name, sort_order: i + 1 });
    });
  }
  return out;
}

async function parseImportFile(f) {
  const out = { rooms: [], guests: [], errors: [], meetings: [], roomDefs: [], blocks: [] };
  const add = (res) => {
    if (!res) return;
    out.errors.push(...res.errors); out.guests.push(...res.guests);
    if (res.room) out.rooms.push(res.room);
    for (const k of ['rooms', 'meetings', 'roomDefs', 'blocks']) if (Array.isArray(res[k])) out[k].push(...res[k]);
  };
  if (/\.csv$/i.test(f.name) || f.type === 'text/csv') {
    const rows = parseCsv(await f.text());
    const res = rows.length > 1 ? parseFlatRows(rows, 'CSV') : null;
    if (!res) out.errors.push('The CSV needs columns: room, slot, full_name.');
    add(res);
    return out;
  }
  const XLSX = await loadXlsx();
  const wb = XLSX.read(await f.arrayBuffer(), { type: 'array', cellDates: true });
  for (const name of wb.SheetNames) {
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: true, defval: '' });
    if (!rows.length || /^(huong dan|instructions|guide|readme)/.test(norm(name))) continue;
    add(parseMasterGrid(name, rows) ?? parseRoomSheet(name, rows) ?? parseFlatRows(rows, `Sheet "${name}"`));
  }
  // khối của nhiều sheet: đánh lại số thứ tự cho duy nhất
  if (!out.guests.length && !out.rooms.length && !out.errors.length) out.errors.push('File format not recognised. Please use a template.');
  return out;
}

const keyText = (t) => norm(t).replace(/\s+/g, ' ').trim();
// Trùng = cùng ngày, phòng, khung giờ, họ tên VÀ công ty ("Alex - East Cap" khác "Alex - Fiera")
const guestKey = (g) => `${g.event_date}|${g.room_id}|${g.slot_id}|${keyText(g.full_name)}|${keyText(g.company)}`;
const cellKey = (g) => `${g.event_date}|${g.room_id}|${g.slot_id}`;

// ---- Nhận ra "cùng một người, viết khác": Jon - Consi ≈ Jonathan - Consillium, Suthee K Asset ≈ Suthee - K Asset
function lev(a, b) {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}
const ratio = (a, b) => (!a && !b ? 1 : 1 - lev(a, b) / Math.max(a.length, b.length));
// bỏ phần "(1 attendee)" khi so tên: "NSR (1 attendee)" ≠ "KTX (1 attendee)"
const toks = (t) => keyText(t).replace(/\(?\s*\d+\s*attendees?\s*\)?/g, ' ').replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
function nameSim(a, b) {
  const A = toks(a), B = toks(b);
  if (!A.length || !B.length) return 0;
  const sa = A.join(' '), sb = B.join(' ');
  if (sa === sb) return 1;
  let best = ratio(sa, sb);
  // Mọi từ của tên ngắn đều khớp (bằng nhau, viết tắt đầu từ ≥3 ký tự, hoặc gõ sai nhẹ) một từ của tên dài
  const [S2, L2] = A.length <= B.length ? [A, B] : [B, A];
  const used = new Set();
  let hits = 0;
  for (const t of S2) {
    const j = L2.findIndex((u, i) => !used.has(i) && (u === t
      || (Math.min(t.length, u.length) >= 3 && (u.startsWith(t) || t.startsWith(u)))
      || (Math.min(t.length, u.length) >= 4 && ratio(t, u) >= 0.75)));
    if (j >= 0) { used.add(j); hits++; }
  }
  if (hits === S2.length && (S2.length > 1 || S2[0].length >= 3)) best = Math.max(best, 0.8 + 0.2 * S2.length / L2.length);
  return best;
}
function companySim(a, b) {
  const A = toks(a), B = toks(b);
  const sa = A.join(' '), sb = B.join(' ');
  if (!sa && !sb) return 1;
  if (!sa || !sb) return 0.7;                                   // một bên không ghi công ty
  if (sa === sb || sa.replace(/ /g, '') === sb.replace(/ /g, '')) return 1;   // Black Rock = Blackrock
  if (Math.min(sa.length, sb.length) >= 2 && (sa.startsWith(sb) || sb.startsWith(sa))) return 0.9; // Consi ≈ Consillium, Dr ≈ Dragon
  const initials = (T) => T.map((t) => t[0]).join('');
  if ((A.length === 1 && B.length > 1 && A[0] === initials(B)) || (B.length === 1 && A.length > 1 && B[0] === initials(A))) return 0.85; // AA = Alpha Absolute
  return Math.max(ratio(sa, sb), nameSim(a, b));
}
/** 0 = khác người; > 0 = có thể cùng người (càng gần 1 càng chắc). */
function personSim(x, y) {
  const n = nameSim(x.full_name, y.full_name);
  const c = companySim(x.company, y.company);
  if (n < 0.75 || c < 0.6) return 0;
  return 0.75 * n + 0.25 * c;
}
/** Ghép cặp tốt nhất (mỗi người chỉ ghép 1 lần). */
function bestPairs(left, right, min = 0.75) {
  const cand = [];
  left.forEach((l, i) => right.forEach((r, j) => { const sc = personSim(l, r); if (sc >= min) cand.push([sc, i, j]); }));
  cand.sort((a, b) => b[0] - a[0]);
  const ul = new Set(), ur = new Set(), out = [];
  for (const [sc, i, j] of cand) if (!ul.has(i) && !ur.has(j)) { ul.add(i); ur.add(j); out.push({ score: sc, a: left[i], b: right[j] }); }
  return out;
}

/** So sánh file với dữ liệu trên web. sync = true: khách không còn trong file → huỷ, cuộc họp không còn → xoá. */
async function planImport(guests, meetings, rooms, sync) {
  const fail = (step, error) => { throw new Error(`${step}: ${errMsg(error)}`); };
  // Phạm vi đồng bộ: các cặp (ngày, phòng) mà file có nói tới — phòng khác / ngày khác không bị đụng tới
  const scope = new Set([
    ...rooms.map((r) => `${r.event_date ?? r.date ?? S.date}|${r.room_id}`),
    ...guests.map((g) => `${g.event_date}|${g.room_id}`),
    ...meetings.map((m) => `${m.event_date}|${m.room_id}`),
  ]);
  const dates = [...new Set([...scope].map((k) => k.split('|')[0]))];
  const rows = [], oldMeetings = [];
  for (const d of dates) {
    const [a, m] = await Promise.all([
      attendeesOn(d),
      sb.from('meetings').select('*').eq('event_date', d),
    ]);
    if (a.error || m.error) fail('Reading current data', a.error || m.error);
    rows.push(...a.data); oldMeetings.push(...m.data);
  }
  const byKey = new Map();
  for (const r of rows) { const k = guestKey(r); if (!byKey.has(k) || byKey.get(k).status === 'cancelled') byKey.set(k, r); }
  const fileKeys = new Set();
  const plan = { add: [], restore: [], cancel: [], same: 0, dupInFile: 0, mAdd: [], mUpdate: [], mDelete: [],
    matches: [], renames: [], fileDups: [] };
  for (const g of guests) {
    const k = guestKey(g);
    if (fileKeys.has(k)) { plan.dupInFile++; continue; }
    fileKeys.add(k);
    const ex = byKey.get(k);
    if (!ex) plan.add.push(g);
    else if (sync && ex.status === 'cancelled') plan.restore.push(ex);
    else plan.same++;
  }
  if (sync) {
    // Chỉ huỷ khách "đã đăng ký"/"vắng" do nhập file; giữ người đã check-in và walk-in người trực thêm
    plan.cancel = rows.filter((r) => scope.has(`${r.event_date}|${r.room_id}`) && !fileKeys.has(guestKey(r))
      && (r.status === 'registered' || r.status === 'no_show') && !r.is_walk_in);
  }
  // Có thể là cùng người viết khác: trong cùng 1 cuộc họp, người trên web không còn trong file ↔ người mới trong file
  const byCell = (list) => { const mp = new Map(); for (const x of list) { const k = cellKey(x); if (!mp.has(k)) mp.set(k, []); mp.get(k).push(x); } return mp; };
  const oldByCell = byCell(rows.filter((r) => r.status !== 'cancelled' && !fileKeys.has(guestKey(r))));
  for (const [k, adds] of byCell(plan.add)) {
    const olds = oldByCell.get(k);
    if (olds) plan.matches.push(...bestPairs(olds, adds).map((m) => ({ ...m, old: m.a, neu: m.b })));
  }
  // Tên gần giống nhau ngay trong file (cùng cuộc họp)
  const seenFile = new Set();
  for (const [, list] of byCell(guests.filter((g) => { const k = guestKey(g); if (seenFile.has(k)) return false; seenFile.add(k); return true; }))) {
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
      if (personSim(list[i], list[j]) >= 0.85) plan.fileDups.push([list[i], list[j]]);
    }
  }
  const mKey = (m) => `${m.event_date}|${m.room_id}|${m.slot_id}`;
  const oldM = new Map(oldMeetings.map((m) => [mKey(m), m]));
  const fileM = new Set();
  for (const m of meetings) {
    if (fileM.has(mKey(m))) continue;
    fileM.add(mKey(m));
    const old = oldM.get(mKey(m));
    if (!old) plan.mAdd.push(m);
    else if (old.title !== m.title || (old.host ?? null) !== (m.host ?? null)) plan.mUpdate.push({ id: old.id, title: m.title, host: m.host });
  }
  if (sync) plan.mDelete = oldMeetings.filter((m) => scope.has(`${m.event_date}|${m.room_id}`) && !fileM.has(mKey(m)));
  return plan;
}

async function updateIds(table, ids, patch, step) {
  for (let i = 0; i < ids.length; i += 200) {
    const { error } = await sb.from(table).update(patch).in('id', ids.slice(i, i + 200));
    if (error) throw new Error(`${step}: ${errMsg(error)}`);
  }
}

async function runImport(data, blockDates, removeRooms, sync = false, confirmPlan = async () => true) {
  const report = { guests: 0, dup: 0, staff: 0, assign: 0, meetings: 0, roomsRemoved: 0, roomsKept: [],
    cancelled: 0, restored: 0, meetingsDeleted: 0 };
  const fail = (step, error) => { throw new Error(`${step}: ${errMsg(error)}`); };
  const withDate = (x) => (x._block == null ? x : (({ _block, ...rest }) => ({ ...rest, event_date: blockDates[_block], ...(x.emails ? { date: blockDates[_block] } : {}) }))(x));
  const guests = data.guests.map(withDate);
  const meetings = data.meetings.map(withDate);
  const rooms = data.rooms.map(withDate);

  // 0. Tính trước thay đổi và hỏi xác nhận (khi đồng bộ có huỷ/khôi phục)
  const plan = await planImport(guests, meetings, rooms, sync);
  if (!(await confirmPlan(plan))) return null;

  // 1. Phòng: tạo/đổi tên/sức chứa theo file
  if (data.roomDefs.length) {
    const { error } = await sb.from('rooms').upsert(data.roomDefs);
    if (error) fail('Updating rooms', error);
    if (removeRooms) {
      for (const r of S.rooms.filter((x) => !data.roomDefs.some((d) => d.id === x.id))) {
        const { error: e } = await sb.from('rooms').delete().eq('id', r.id);
        if (e) report.roomsKept.push(r.name); else report.roomsRemoved++;
      }
    }
  } else {
    const renames = rooms.filter((r) => r.name && r.name !== roomName(r.room_id));
    if (renames.length) {
      const map = new Map(renames.map((r) => [r.room_id, r.name]));
      const { error } = await sb.from('rooms').upsert(S.rooms.filter((r) => map.has(r.id)).map((r) => ({ ...r, name: map.get(r.id) })));
      if (error) fail('Renaming rooms', error);
    }
  }

  // 2. Thêm ngày mới vào danh sách ngày sự kiện
  const dates = [...new Set([...guests, ...meetings].map((g) => g.event_date))];
  const newDates = dates.filter((d) => !(S.settings.event_dates || []).includes(d));
  if (newDates.length) {
    const { error } = await sb.from('settings').update({ event_dates: [...(S.settings.event_dates || []), ...newDates].sort() }).eq('id', true);
    if (error) fail('Adding dates', error);
  }

  // 3. Người trực: tạo tài khoản (nếu chưa có) + phân công phòng
  if (rooms.some((r) => r.emails.length)) {
    const [st, as] = await Promise.all([sb.from('staff').select('*'), sb.from('room_assignments').select('*')]);
    if (st.error || as.error) fail('Reading staff', st.error || as.error);
    const known = new Set(st.data.map((s) => s.email));
    const assigned = new Set(as.data.map((a) => `${a.email}|${a.room_id}|${a.event_date ?? ''}`));
    for (const r of rooms) {
      for (const email of r.emails) {
        if (!known.has(email)) {
          const { error } = await sb.from('staff').insert({ email, full_name: r.staffName || null, role: 'staff' });
          if (error) fail(`Adding ${email}`, error);
          known.add(email); report.staff++;
        }
        const key = `${email}|${r.room_id}|${r.date ?? ''}`;
        if (!assigned.has(key) && !assigned.has(`${email}|${r.room_id}|`)) { // đã phân công "mọi ngày" thì thôi
          const { error } = await sb.from('room_assignments').insert({ email, room_id: r.room_id, event_date: r.date });
          if (error) fail(`Assigning ${email}`, error);
          assigned.add(key); report.assign++;
        }
      }
    }
  }

  // 4. Cuộc họp
  if (plan.mAdd.length) {
    const { error } = await sb.from('meetings').insert(plan.mAdd);
    if (error) fail('Adding meetings', error);
  }
  for (const m of plan.mUpdate) {
    const { error } = await sb.from('meetings').update({ title: m.title, host: m.host }).eq('id', m.id);
    if (error) fail('Updating meetings', error);
  }
  for (const m of plan.mDelete) {
    const { error } = await sb.from('meetings').delete().eq('id', m.id);
    if (error) fail('Deleting meetings', error);
  }
  report.meetings = plan.mAdd.length + plan.mUpdate.length;
  report.meetingsDeleted = plan.mDelete.length;

  // 5. Khách: đổi tên (cùng người viết khác, giữ check-in) / thêm mới / khôi phục / huỷ
  for (const rn of plan.renames) {
    const { error } = await sb.from('attendees').update({ full_name: rn.full_name, company: rn.company }).eq('id', rn.id);
    if (error) fail(`Updating ${rn.full_name}`, error);
  }
  report.renamed = plan.renames.length;
  for (let i = 0; i < plan.add.length; i += 500) {
    const { error } = await sb.from('attendees').insert(plan.add.slice(i, i + 500));
    if (error) fail(`Importing guests (batch ${i / 500 + 1})`, error);
  }
  await updateIds('attendees', plan.restore.map((r) => r.id), { status: 'registered' }, 'Restoring guests');
  await updateIds('attendees', plan.cancel.map((r) => r.id), { status: 'cancelled' }, 'Cancelling guests');
  report.restored = plan.restore.length;
  report.cancelled = plan.cancel.length;
  report.dup = plan.same;
  report.dupInFile = plan.dupInFile;
  report.guests = plan.add.length;
  return report;
}

/** Hộp xem lại trước khi áp dụng: tên có thể trùng người (chọn từng cặp), trùng trong file, huỷ/khôi phục, xoá cuộc họp. */
function reviewPlan(plan) {
  if (!plan.cancel.length && !plan.restore.length && !plan.mDelete.length && !plan.matches.length && !plan.fileDups.length) return Promise.resolve(true);
  const place = (g) => `${roomName(g.room_id)} · ${hhmm(slotById(g.slot_id)?.start_time)} · ${fmtDate(g.event_date)}`;
  const who = (g) => [h('strong', null, g.full_name), g.company ? h('span', { class: 'muted' }, ` · ${g.company}`) : null];
  const names = (list) => list.slice(0, 8).map((g) => `${g.full_name} (${place(g)})`).join('; ') + (list.length > 8 ? `; … and ${list.length - 8} more` : '');
  const checks = plan.matches.map(() => h('input', { type: 'checkbox', checked: true }));
  const summary = h('p', { class: 'review-summary' });
  const cancelP = h('p', { class: 'small' });
  const recount = () => {
    const same = plan.matches.filter((_, i) => checks[i].checked);
    const sameOld = new Set(same.map((m) => m.old.id)), sameNew = new Set(same.map((m) => m.neu));
    const adds = plan.add.filter((g) => !sameNew.has(g)).length;
    const cancelList = plan.cancel.filter((r) => !sameOld.has(r.id));
    const cancels = cancelList.length;
    cancelP.replaceChildren(...(cancels ? [h('strong', null, 'No longer in the file → Cancelled: '), names(cancelList)] : []));
    cancelP.hidden = !cancels;
    summary.textContent = `Result: ${same.length} name updates (check-in kept), ${adds} new guests, ${cancels} cancelled`
      + (plan.restore.length ? `, ${plan.restore.length} restored` : '') + (plan.mDelete.length ? `, ${plan.mDelete.length} meetings deleted` : '') + '.';
  };
  checks.forEach((c) => c.addEventListener('change', recount));
  recount();
  const body = h('div', { class: 'stack' },
    plan.matches.length ? h('div', { class: 'stack' },
      h('h3', null, `Possibly the same person, written differently (${plan.matches.length})`),
      h('p', { class: 'small muted' }, 'Ticked = same person: the name on the site is updated to the file and their check-in is kept. Untick if they are different people.'),
      h('ul', { class: 'match-list' }, plan.matches.map((m, i) => h('li', null,
        h('label', { class: 'match' }, checks[i],
          h('span', { class: 'match-body' },
            h('span', { class: 'match-row' }, h('span', { class: 'match-tag' }, 'On site'), who(m.old),
              m.old.status === 'checked_in' ? h('span', { class: 'att-time' }, ` ✓ ${fmtTime(m.old.checked_in_at)}`) : null),
            h('span', { class: 'match-row' }, h('span', { class: 'match-tag file' }, 'In file'), who(m.neu)),
            h('span', { class: 'small muted' }, `${place(m.neu)} · ${Math.round(m.score * 100)}% similar`))))))) : null,
    plan.fileDups.length ? h('div', { class: 'stack' },
      h('h3', null, `Similar names inside the file (${plan.fileDups.length})`),
      h('p', { class: 'small muted' }, 'Both will be imported. If they are the same person, fix the Excel and upload again.'),
      h('ul', { class: 'small' }, plan.fileDups.map(([x, y]) => h('li', null, `${x.full_name}${x.company ? ' · ' + x.company : ''}  ↔  ${y.full_name}${y.company ? ' · ' + y.company : ''}  (${place(x)})`)))) : null,
    cancelP,
    plan.restore.length ? h('p', { class: 'small' }, h('strong', null, 'Back in the file → Restored: '), names(plan.restore)) : null,
    plan.mDelete.length ? h('p', { class: 'small' }, h('strong', null, 'Meetings deleted: '), plan.mDelete.map((m) => `${m.title} (${roomName(m.room_id)})`).join(', ')) : null,
    summary);
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      if (ok) {
        const same = plan.matches.filter((_, i) => checks[i].checked);
        const sameOld = new Set(same.map((m) => m.old.id)), sameNew = new Set(same.map((m) => m.neu));
        plan.renames = same.map((m) => ({ id: m.old.id, full_name: m.neu.full_name, company: m.neu.company ?? null }));
        plan.add = plan.add.filter((g) => !sameNew.has(g));
        plan.cancel = plan.cancel.filter((r) => !sameOld.has(r.id));
      }
      resolve(ok); close();
    };
    const close = openModal('Review changes', body, [
      h('button', { type: 'button', class: 'btn', onclick: () => finish(false) }, 'Cancel'),
      h('button', { type: 'button', class: 'btn primary', onclick: () => finish(true) }, 'Apply'),
    ]);
  });
}

function addDays(d, n) { const x = new Date(`${d}T12:00:00`); x.setDate(x.getDate() + n); return x.toLocaleDateString('sv'); }

function importFile() {
  const file = h('input', { type: 'file', accept: '.xlsx,.xls,.csv' });
  const preview = h('div', { class: 'stack' });
  let parsed = null;
  let dateInputs = [];
  let dayChecks = [];
  let removeBox = null;
  const syncBox = h('input', { type: 'checkbox', checked: true });

  file.addEventListener('change', async () => {
    const f = file.files[0];
    if (!f) return;
    importBtn.disabled = true;
    preview.replaceChildren(h('p', { class: 'muted' }, 'Reading file…'));
    try { parsed = await parseImportFile(f); }
    catch (e) { preview.replaceChildren(h('p', { class: 'error' }, e.message)); return; }

    // Đồng bộ mặc định chỉ bật cho file master (lịch đầy đủ); file lẻ/CSV mặc định chỉ THÊM khách
    syncBox.checked = parsed.blocks.length > 0;
    // Khối ngày (định dạng master): chọn ngày cho từng khối
    const evDates = [...(S.settings.event_dates || [])].sort();
    dateInputs = parsed.blocks.map((b, i) => h('input', { type: 'date', required: true, 'aria-label': `Date for block ${i + 1}`,
      value: b.defaultDate || evDates[i] || addDays(S.date, i) }));
    // Chọn ngày cần cập nhật: ngày bỏ tick sẽ không bị đụng tới
    dayChecks = parsed.blocks.map((b, i) => {
      const cb = h('input', { type: 'checkbox', checked: true, 'aria-label': `Import ${b.label || `day ${i + 1}`}` });
      cb.addEventListener('change', () => {
        dateInputs[i].disabled = !cb.checked;
        cb.closest('tr').classList.toggle('skipped', !cb.checked);
        importBtn.disabled = !dayChecks.some((c) => c.checked);
      });
      return cb;
    });
    const blockTable = parsed.blocks.length ? h('div', { class: 'scroll-x' }, h('table', { class: 'preview' },
      h('thead', null, h('tr', null, h('th', null, 'Import'), h('th', null, 'Block'), h('th', null, 'Columns'), h('th', null, 'Date'), h('th', null, 'Meetings'), h('th', null, 'Guests'))),
      h('tbody', null, parsed.blocks.map((b, i) => h('tr', null,
        h('td', null, dayChecks[i]),
        h('td', null, b.label || `Day ${i + 1}`), h('td', null, b.range), h('td', null, dateInputs[i]),
        h('td', { class: 'num' }, b.meetings), h('td', { class: 'num' }, b.guests)))))) : null;

    const roomDefsTable = parsed.roomDefs.length ? h('p', { class: 'small' }, h('strong', null, 'Rooms: '),
      parsed.roomDefs.map((d) => d.name).join(', ')) : null;
    const extra = parsed.roomDefs.length ? S.rooms.filter((r) => !parsed.roomDefs.some((d) => d.id === r.id)) : [];
    removeBox = extra.length ? h('input', { type: 'checkbox', checked: true }) : null;

    const roomTable = !parsed.blocks.length && parsed.rooms.length ? h('div', { class: 'scroll-x' }, h('table', { class: 'preview' },
      h('thead', null, h('tr', null, h('th', null, 'Sheet'), h('th', null, 'Room'), h('th', null, 'Staff'), h('th', null, 'Date'), h('th', null, 'Guests'))),
      h('tbody', null, parsed.rooms.map((r) => h('tr', null,
        h('td', null, r.sheetName),
        h('td', null, r.name || roomName(r.room_id)),
        h('td', null, r.emails.length ? r.emails.join(', ') : h('span', { class: 'error' }, 'not set')),
        h('td', null, r.date ? fmtDate(r.date) : `${fmtDate(S.date)} (selected)`),
        h('td', { class: 'num' }, r.count)))))) : null;
    const staffEmails = [...new Set(parsed.rooms.flatMap((r) => r.emails))];

    preview.replaceChildren(...[
      h('p', null, h('strong', null, `${parsed.guests.length} guests`),
        parsed.meetings.length ? `, ${parsed.meetings.length} meetings` : '',
        parsed.blocks.length ? ` over ${parsed.blocks.length} days` : parsed.rooms.length ? ` in ${parsed.rooms.length} rooms` : '',
        '. Guests already on the site (same name + company in the same room and slot) are not added twice.'),
      parsed.blocks.length ? h('p', { class: 'small' }, 'Tick the days to update and check their dates. Unticked days are not changed at all.') : null,
      blockTable, roomDefsTable,
      removeBox ? h('label', { class: 'field checkbox' }, removeBox,
        `Delete rooms not in the file: ${extra.map((r) => r.name).join(', ')} (only if they have no guests)`) : null,
      roomTable,
      h('label', { class: 'field checkbox sync-box' }, syncBox,
        h('span', null, h('strong', null, 'Sync with file'), ': guests no longer in the file become "Cancelled", meetings no longer in the file are deleted. ',
          'Checked-in guests and walk-ins are always kept. Only rooms and dates in the file are affected.')),
      staffEmails.length ? h('p', { class: 'small muted' },
        `These staff will be added and assigned to their rooms: ${staffEmails.join(', ')}`) :
        parsed.blocks.length ? h('p', { class: 'small muted' },
          'The file has no staff email row — assign room staff in the Staff tab after importing.') : null,
      parsed.errors.length ? h('details', { open: parsed.errors.length < 6 },
        h('summary', { class: 'error' }, `${parsed.errors.length} warnings (those parts are skipped)`),
        h('ul', { class: 'small' }, parsed.errors.slice(0, 100).map((e) => h('li', null, e)))) : null,
    ].filter(Boolean));
    importBtn.disabled = !parsed.guests.length && !parsed.meetings.length && !parsed.rooms.some((r) => r.emails.length);
  });

  const importBtn = h('button', { type: 'button', class: 'btn primary', disabled: true, onclick: async () => {
    const blockDates = dateInputs.map((i) => i.value);
    const picked = new Set(dayChecks.map((c, i) => (c.checked ? i : -1)).filter((i) => i >= 0));
    if (dayChecks.length && !picked.size) return toast('Tick at least one day to import', 'error');
    const pickedDates = [...picked].map((i) => blockDates[i]);
    if (pickedDates.some((d) => !d)) return toast('Pick a date for every ticked day', 'error');
    if (new Set(pickedDates).size !== pickedDates.length) return toast('Each day must have a different date', 'error');
    // Chỉ lấy dữ liệu của các ngày được tick (file 1 sheet/phòng hoặc CSV không có khối → giữ nguyên)
    const inPicked = (x) => x._block == null || picked.has(x._block);
    const data = dayChecks.length ? { ...parsed, guests: parsed.guests.filter(inPicked),
      meetings: parsed.meetings.filter(inPicked), rooms: parsed.rooms.filter(inPicked) } : parsed;
    importBtn.disabled = true;
    importBtn.textContent = 'Importing…';
    try {
      const r = await runImport(data, blockDates, removeBox?.checked, syncBox.checked, reviewPlan);
      if (!r) { importBtn.disabled = false; importBtn.textContent = 'Import'; return; }
      toast(`Imported ${r.guests} guests` + (r.dup ? `, ${r.dup} unchanged` : '') +
        (r.dupInFile ? `, ${r.dupInFile} duplicate rows in file skipped` : '') +
        (r.renamed ? `, ${r.renamed} names updated` : '') +
        (r.cancelled ? `, ${r.cancelled} cancelled` : '') + (r.restored ? `, ${r.restored} restored` : '') +
        (r.meetingsDeleted ? `, ${r.meetingsDeleted} meetings deleted` : '') +
        (r.meetings ? `, ${r.meetings} meetings added/updated` : '') +
        (r.staff ? `, ${r.staff} staff added` : '') + (r.assign ? `, ${r.assign} room assignments` : '') +
        (r.roomsRemoved ? `, ${r.roomsRemoved} unused rooms deleted` : '') +
        (r.roomsKept.length ? ` (kept ${r.roomsKept.join(', ')} because they have guests)` : ''), 'success');
      close();
      if (pickedDates.length && !pickedDates.includes(S.date)) S.date = [...pickedDates].sort()[0];
      await reloadConfig('Rooms and dates updated');
      await refresh();
    } catch (e) {
      toast(e.message, 'error');
      importBtn.disabled = false; importBtn.textContent = 'Import';
      await refresh();
    }
  } }, 'Import');

  const close = openModal('Import from Excel / CSV', h('div', { class: 'stack' },
    h('p', { class: 'small' }, h('strong', null, 'Tip: '), 'download the current data below, edit it in Excel, then upload it here — no need to rebuild the file.'),
    h('p', { class: 'small' }, 'Two layouts are supported: the ', h('strong', null, 'master file'),
      ' (header row "Room 6 (60) | Room 5 (40) …", one column block per day, the cell on each time row is the meeting, guests below it) or a ',
      h('strong', null, 'workbook with one sheet per room'), '.'),
    h('div', { class: 'toolbar wrap-row' },
      h('button', { type: 'button', class: 'btn small primary', onclick: () => exportMaster([S.date]) }, `Current data: ${fmtDate(S.date)}`),
      h('button', { type: 'button', class: 'btn small', onclick: () => exportMaster((S.settings.event_dates || []).length ? S.settings.event_dates : [S.date]) }, 'Current data: all days'),
      h('a', { class: 'btn small', href: 'template-master.xlsx', download: true }, 'Empty master template'),
      h('a', { class: 'btn small', href: 'template-per-room.xlsx', download: true }, 'One-sheet-per-room template'),
      h('a', { class: 'btn small', href: 'sample-data.xlsx', download: true }, 'Sample data to try')),
    file, preview), [h('button', { type: 'button', class: 'btn', onclick: () => close() }, 'Close'), importBtn]);
}
