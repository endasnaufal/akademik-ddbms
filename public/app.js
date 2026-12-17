const state = {
  health: null,
  healthError: null,
  stats: null,
  statsError: null,
  totals: null,
  totalsError: null,
  students: [],
  studentsError: null,
  courses: [],
  coursesError: null,
  servedBy: null,
  transactions: [],
  transactionsError: null,
  selectedStudentId: null,
  enrolling: false,
  lastUpdated: null,
};

const SHARD_FALLBACK = ['shard1', 'shard2', 'shard3'];

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[char]));
}

async function api(path, options = {}) {
  const headers = { Accept: 'application/json' };
  if (options.body) headers['Content-Type'] = 'application/json';
  let res;
  try {
    res = await fetch(path, { ...options, headers });
  } catch {
    const err = new Error('API tidak dapat dihubungi. Pastikan server berjalan di http://localhost:3000.');
    err.network = true;
    throw err;
  }
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { error: text || 'Respons server bukan JSON.' };
  }
  if (!res.ok) {
    const err = new Error((data && data.error) || `Permintaan gagal dengan HTTP ${res.status}.`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return { data, res };
}

function formatGpa(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return '-';
  return new Intl.NumberFormat('id-ID', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(number);
}

function formatNumber(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return '-';
  return new Intl.NumberFormat('id-ID').format(number);
}

function formatDateTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '-';
  return new Intl.DateTimeFormat('id-ID', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).format(date);
}

function formatTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '-';
  return new Intl.DateTimeFormat('id-ID', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).format(date);
}

function statusClass(status) {
  if (status === 'COMMITTED') return 'ok';
  if (status === 'ABORTED') return 'err';
  return 'pending';
}

function kindLabel(kind) {
  if (kind === 'enrollment') return 'Enrollment';
  if (kind === 'course') return 'Mata kuliah';
  return kind || 'Transaksi';
}

function transactionSummary(entry) {
  const details = entry && entry.details ? entry.details : {};
  if (entry && entry.kind === 'enrollment') {
    return `Mahasiswa ${details.student_id ?? '-'} ke mata kuliah ${details.course_id ?? '-'}`;
  }
  if (entry && entry.kind === 'course') {
    return `${details.code || 'MK'} ${details.name || ''}`.trim();
  }
  return '';
}

function errorReasonTitle(reason) {
  const titles = {
    QUOTA_EXHAUSTED: 'Kuota mata kuliah habis',
    ALREADY_ENROLLED: 'Mahasiswa sudah terdaftar',
    STUDENT_NOT_FOUND: 'Mahasiswa tidak ditemukan',
    COURSE_NOT_FOUND: 'Mata kuliah tidak ditemukan',
    SHARD_UNAVAILABLE: 'Shard tidak dapat dihubungi',
  };
  return titles[reason] || 'Transaksi dibatalkan';
}

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  const button = $('#btn-theme');
  if (!button) return;
  if (theme === 'dark') {
    button.textContent = 'Mode terang';
    button.setAttribute('aria-label', 'Aktifkan mode terang');
  } else {
    button.textContent = 'Mode gelap';
    button.setAttribute('aria-label', 'Aktifkan mode gelap');
  }
}

function initTheme() {
  let saved = null;
  try {
    saved = localStorage.getItem('sia-theme');
  } catch {
    saved = null;
  }
  const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  const theme = saved === 'dark' || saved === 'light' ? saved : (prefersDark ? 'dark' : 'light');
  applyTheme(theme);
}

function toggleTheme() {
  const current = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
  const next = current === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  try {
    localStorage.setItem('sia-theme', next);
  } catch {
    // Preferensi tema tidak tersimpan bila localStorage diblokir.
  }
}

function activateView(viewName, focusTab = false) {
  $$('.tab-btn').forEach((button) => {
    const selected = button.dataset.view === viewName;
    button.setAttribute('aria-selected', selected ? 'true' : 'false');
    button.tabIndex = selected ? 0 : -1;
    if (selected && focusTab) button.focus();
  });
  $$('.view').forEach((view) => {
    view.hidden = view.id !== `view-${viewName}`;
  });
  if (viewName === 'transaksi') {
    loadTransactions();
  }
}

function handleTabKeydown(event) {
  const tabs = $$('.tab-btn');
  const index = tabs.indexOf(document.activeElement);
  if (index === -1) return;
  let next = null;
  if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
  if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
  if (event.key === 'Home') next = 0;
  if (event.key === 'End') next = tabs.length - 1;
  if (next === null) return;
  event.preventDefault();
  activateView(tabs[next].dataset.view, true);
}

function setRefreshing(busy) {
  const button = $('#btn-refresh');
  button.disabled = busy;
  button.textContent = busy ? 'Memuat...' : 'Muat ulang';
  $('#main').setAttribute('aria-busy', busy ? 'true' : 'false');
}

function renderHealthSummary() {
  const text = $('#health-text');
  const dot = $('#health-summary .status-dot');
  if (state.health && Array.isArray(state.health.shards)) {
    const total = state.health.shards.length;
    const up = state.health.shards.filter((shard) => shard.status === 'up').length;
    text.textContent = `${up} dari ${total} shard aktif`;
    dot.className = `status-dot ${up === total ? 'up' : 'down'}`;
  } else {
    text.textContent = 'Status shard tidak tersedia';
    dot.className = 'status-dot unknown';
  }
}

function renderShardList() {
  const container = $('#shard-list');
  const ledger = $('#ledger-total');

  if (state.healthError) {
    container.innerHTML = `
      <div class="inline-error">
        <p>${esc(state.healthError)}</p>
        <button type="button" class="btn btn-secondary" data-action="retry-core">Coba lagi</button>
      </div>
    `;
    ledger.innerHTML = '';
    return;
  }

  if (!state.health || !Array.isArray(state.health.shards)) {
    container.innerHTML = '<p class="loading-text">Memuat status dan statistik shard...</p>';
    ledger.innerHTML = '';
    return;
  }

  const statsShards = state.stats && Array.isArray(state.stats.shards) ? state.stats.shards : [];
  const maxStudents = Math.max(1, ...statsShards.map((shard) => Number(shard.students) || 0));

  container.innerHTML = state.health.shards.map((shard) => {
    const up = shard.status === 'up';
    const stat = statsShards.find((item) => item.shard === shard.shard);
    let statsHtml;
    if (!up) {
      statsHtml = '<p class="shard-stats muted">Shard tidak aktif. Data pada shard ini tidak dapat dibaca.</p>';
    } else if (!stat) {
      statsHtml = '<p class="shard-stats muted">Statistik shard belum tersedia.</p>';
    } else {
      const width = Math.round((Number(stat.students) / maxStudents) * 100);
      statsHtml = `
        <p class="shard-stats">
          <span><strong>${formatNumber(stat.students)}</strong> mahasiswa</span>
          <span><strong>${formatNumber(stat.enrollments)}</strong> enrollment</span>
          <span><strong>${formatNumber(stat.total_credits)}</strong> SKS</span>
        </p>
        <div class="meter" role="img" aria-label="Sebaran mahasiswa ${esc(shard.shard)}: ${formatNumber(stat.students)} dari ${formatNumber(maxStudents)} mahasiswa terbanyak">
          <span style="width: ${width}%"></span>
        </div>
      `;
    }
    return `
      <article class="shard-row ${up ? '' : 'is-down'}">
        <div class="shard-head">
          <div>
            <span class="shard-name">${esc(shard.shard)}</span>
            <span class="shard-port">:${esc(shard.port)}</span>
          </div>
          <span class="shard-status ${up ? 'up' : 'down'}" title="${esc(shard.error || '')}">
            <span class="status-dot ${up ? 'up' : 'down'}" aria-hidden="true"></span>
            ${up ? `aktif, ${esc(shard.ms)} ms` : 'tidak terjangkau'}
          </span>
        </div>
        ${statsHtml}
      </article>
    `;
  }).join('');

  if (state.totalsError || state.statsError) {
    ledger.innerHTML = `
      <div class="inline-error">
        <p>Ringkasan lintas shard tidak tersedia: ${esc(state.totalsError || state.statsError)}</p>
        <button type="button" class="btn btn-secondary" data-action="retry-core">Coba lagi</button>
      </div>
    `;
  } else if (state.totals && state.stats) {
    ledger.innerHTML = `
      <p>Total lintas shard: <strong>${formatNumber(state.totals.total_students)}</strong> mahasiswa,
      <strong>${formatNumber(state.stats.total_enrollments)}</strong> enrollment,
      <strong>${formatNumber(state.totals.total_credits)}</strong> SKS.
      Rata-rata IPK tertimbang <strong>${formatGpa(state.totals.average_gpa)}</strong>.</p>
    `;
  } else {
    ledger.innerHTML = '<p class="loading-text">Memuat ringkasan lintas shard...</p>';
  }
}

async function loadHealthAndStats() {
  try {
    const res = await fetch('/health', { cache: 'no-store' });
    const data = await res.json().catch(() => null);
    if (!data || !Array.isArray(data.shards)) {
      throw new Error('Respons health tidak valid.');
    }
    state.health = data;
    state.healthError = null;
  } catch (err) {
    state.health = null;
    state.healthError = err && err.message && err.name !== 'TypeError'
      ? err.message
      : 'Status shard tidak dapat dimuat. Pastikan API berjalan.';
  }
  renderHealthSummary();

  const [statsResult, totalsResult] = await Promise.allSettled([api('/stats'), api('/total-credits')]);
  if (statsResult.status === 'fulfilled') {
    state.stats = statsResult.value.data;
    state.statsError = null;
  } else {
    state.stats = null;
    state.statsError = statsResult.reason.message || 'Statistik shard gagal dimuat.';
  }
  if (totalsResult.status === 'fulfilled') {
    state.totals = totalsResult.value.data;
    state.totalsError = null;
  } else {
    state.totals = null;
    state.totalsError = totalsResult.reason.message || 'Total lintas shard gagal dimuat.';
  }
  renderShardList();
  return !state.healthError;
}

function populateStudentSelect() {
  const select = $('#enroll-student');
  const previous = select.value;
  const placeholder = state.students.length ? 'Pilih mahasiswa' : 'Belum ada mahasiswa';
  select.innerHTML = `<option value="">${placeholder}</option>` + state.students.map((student) => (
    `<option value="${student.id}">#${student.id} ${esc(student.name)} - ${esc(student.major)} (${esc(student.shard)}, ${formatNumber(student.credits)} SKS)</option>`
  )).join('');
  if (previous && state.students.some((student) => String(student.id) === previous)) {
    select.value = previous;
  }
}

function populateCourseSelect() {
  const select = $('#enroll-course');
  const previous = select.value;
  const placeholder = state.courses.length ? 'Pilih mata kuliah' : 'Belum ada mata kuliah';
  select.innerHTML = `<option value="">${placeholder}</option>` + state.courses.map((course) => (
    `<option value="${course.id}">${esc(course.code)} ${esc(course.name)} - ${formatNumber(course.credits)} SKS, sisa kuota ${formatNumber(course.quota)}</option>`
  )).join('');
  if (previous && state.courses.some((course) => String(course.id) === previous)) {
    select.value = previous;
  }
}

function updateEnrollPreview() {
  const preview = $('#enroll-preview');
  const submit = $('#btn-enroll');
  const hasData = state.students.length > 0 && state.courses.length > 0;
  submit.disabled = state.enrolling || !hasData;

  if (!state.students.length && !state.courses.length) {
    preview.textContent = 'Data mahasiswa dan mata kuliah belum tersedia. Tambahkan data terlebih dahulu.';
    return;
  }
  if (!state.students.length) {
    preview.textContent = 'Belum ada mahasiswa. Tambahkan mahasiswa di tab Mahasiswa terlebih dahulu.';
    return;
  }
  if (!state.courses.length) {
    preview.textContent = 'Belum ada mata kuliah. Tambahkan mata kuliah di tab Mata Kuliah terlebih dahulu.';
    return;
  }

  const studentId = Number($('#enroll-student').value);
  const courseId = Number($('#enroll-course').value);
  const student = state.students.find((item) => item.id === studentId);
  const course = state.courses.find((item) => item.id === courseId);
  if (!student || !course) {
    preview.textContent = 'Pilih mahasiswa dan mata kuliah untuk melihat peserta 2PC.';
    return;
  }

  const shardNames = state.health && Array.isArray(state.health.shards)
    ? state.health.shards.map((shard) => shard.shard)
    : SHARD_FALLBACK;
  const participants = [student.shard, ...shardNames.filter((name) => name !== student.shard)];
  let text = `Mahasiswa ${student.id} (${student.name}) tersimpan di ${student.shard}. 2PC melibatkan ${participants.join(', ')}. Sisa kuota ${course.code} saat ini ${course.quota}.`;
  if (course.quota <= 0) {
    text += ' Kuota habis; peserta shard pemilik mata kuliah akan memberi suara NO.';
  }
  preview.innerHTML = `
    <p>${esc(text)}</p>
    <div class="tag-row">
      ${participants.map((name, index) => `<span class="tag">${esc(name)}${index === 0 ? ' (pemilik)' : ''}</span>`).join('')}
    </div>
  `;
}

function renderStudentList() {
  const container = $('#student-list');
  const count = $('#student-count');

  if (state.studentsError) {
    count.textContent = 'Gagal memuat';
    container.innerHTML = `
      <div class="inline-error">
        <p>${esc(state.studentsError)}</p>
        <button type="button" class="btn btn-secondary" data-action="retry-students">Coba lagi</button>
      </div>
    `;
    return;
  }

  const query = ($('#student-search').value || '').trim().toLowerCase();
  const all = state.students;
  const list = query
    ? all.filter((student) => `${student.id} ${student.name} ${student.major} ${student.shard}`.toLowerCase().includes(query))
    : all;

  count.textContent = query
    ? `${formatNumber(list.length)} dari ${formatNumber(all.length)} mahasiswa`
    : `${formatNumber(all.length)} mahasiswa dari tiga shard`;

  if (!all.length) {
    container.innerHTML = '<p class="empty-state">Belum ada mahasiswa. Gunakan tombol Tambah mahasiswa untuk menulis data pertama ke shard hasil hash.</p>';
    return;
  }
  if (!list.length) {
    container.innerHTML = `<p class="empty-state">Tidak ada mahasiswa yang cocok dengan kata kunci "${esc(query)}". Coba kata kunci lain.</p>`;
    return;
  }

  container.innerHTML = `
    <ul class="student-rows">
      ${list.map((student) => `
        <li>
          <button type="button" class="student-row" data-student-id="${student.id}" ${state.selectedStudentId === student.id ? 'aria-current="true"' : ''}>
            <span class="student-id">${student.id}</span>
            <span class="student-main">
              <span class="student-name">${esc(student.name)}</span>
              <span class="student-meta">${esc(student.major)} | ${formatNumber(student.credits)} SKS | IPK ${formatGpa(student.gpa)}</span>
            </span>
            <span class="tag">${esc(student.shard)}</span>
          </button>
        </li>
      `).join('')}
    </ul>
  `;
}

async function loadStudents() {
  try {
    const { data } = await api('/students');
    state.students = Array.isArray(data) ? data : [];
    state.studentsError = null;
    populateStudentSelect();
    renderStudentList();
    updateEnrollPreview();
    return true;
  } catch (err) {
    state.studentsError = err.message || 'Data mahasiswa gagal dimuat.';
    state.students = [];
    populateStudentSelect();
    renderStudentList();
    updateEnrollPreview();
    return false;
  }
}

async function selectStudent(studentId, options = {}) {
  state.selectedStudentId = Number(studentId);
  if (!options.keepList) renderStudentList();
  const detail = $('#student-detail');
  detail.innerHTML = `<p class="loading-text">Memuat transkrip dan enrollment mahasiswa ${esc(studentId)}...</p>`;
  try {
    const [studentResult, enrollmentsResult] = await Promise.all([
      api(`/students/${studentId}`),
      api(`/students/${studentId}/enrollments`),
    ]);
    if (state.selectedStudentId !== Number(studentId)) return;
    const student = studentResult.data;
    const enrollmentData = enrollmentsResult.data;
    const enrollments = Array.isArray(enrollmentData.enrollments) ? enrollmentData.enrollments : [];
    detail.innerHTML = `
      <div class="detail-title-row">
        <div>
          <p class="detail-name">${esc(student.name)}</p>
          <p class="detail-sub">NIM ${student.id} | ${esc(student.major)}</p>
        </div>
        <span class="tag">${esc(student.shard)}</span>
      </div>
      <dl class="detail-stats">
        <div>
          <dt>SKS transkrip</dt>
          <dd>${formatNumber(student.credits)}</dd>
        </div>
        <div>
          <dt>IPK</dt>
          <dd>${formatGpa(student.gpa)}</dd>
        </div>
        <div>
          <dt>Enrollment</dt>
          <dd>${formatNumber(enrollmentData.count ?? enrollments.length)}</dd>
        </div>
      </dl>
      <h4 class="subsection-title">Mata kuliah diambil (${formatNumber(enrollments.length)})</h4>
      ${enrollments.length ? `
        <ul class="enrollment-list">
          ${enrollments.map((item) => `
            <li class="enrollment-row">
              <div class="enrollment-main">
                <span class="enrollment-code">${esc(item.course_code)}</span>
                <span class="enrollment-name">${esc(item.course_name)}</span>
                <span class="enrollment-date">${esc(formatDateTime(item.created_at))}</span>
              </div>
              <span class="enrollment-credits">${formatNumber(item.credits)} SKS</span>
            </li>
          `).join('')}
        </ul>
      ` : '<p class="empty-state">Mahasiswa ini belum mengambil mata kuliah. Gunakan Meja Kerja untuk memproses enrollment.</p>'}
    `;
  } catch (err) {
    if (state.selectedStudentId !== Number(studentId)) return;
    detail.innerHTML = `
      <div class="inline-error">
        <p>Data mahasiswa ${esc(studentId)} gagal dimuat: ${esc(err.message)}</p>
        <button type="button" class="btn btn-secondary" data-action="retry-student" data-id="${esc(studentId)}">Coba lagi</button>
      </div>
    `;
  }
}

function renderCourseList() {
  const container = $('#course-list');
  const served = $('#course-served');

  if (state.coursesError) {
    served.textContent = 'Gagal memuat';
    container.innerHTML = `
      <div class="inline-error">
        <p>${esc(state.coursesError)}</p>
        <button type="button" class="btn btn-secondary" data-action="retry-courses">Coba lagi</button>
      </div>
    `;
    return;
  }

  served.textContent = state.servedBy ? `Dibaca dari replika ${state.servedBy}` : 'Replika acak';
  if (!state.courses.length) {
    container.innerHTML = '<p class="empty-state">Belum ada mata kuliah. Gunakan tombol Tambah mata kuliah untuk menulis data ke semua replika melalui 2PC.</p>';
    return;
  }

  const maxQuota = Math.max(1, ...state.courses.map((course) => Number(course.quota) || 0));
  container.innerHTML = state.courses.map((course) => {
    const width = Math.round((Number(course.quota) / maxQuota) * 100);
    return `
      <article class="course-row">
        <div class="course-code">${esc(course.code)}</div>
        <div class="course-main">
          <strong>${esc(course.name)}</strong>
          <span>Direplikasi ke tiga shard melalui 2PC</span>
        </div>
        <div class="course-quota">
          <span class="quota-label">Sisa kuota</span>
          <strong>${formatNumber(course.quota)}</strong>
          <div class="meter" role="img" aria-label="Sisa kuota ${esc(course.code)}: ${formatNumber(course.quota)}, skala relatif terhadap kuota tertinggi ${formatNumber(maxQuota)}">
            <span style="width: ${width}%"></span>
          </div>
        </div>
        <div class="course-credits"><strong>${formatNumber(course.credits)}</strong> SKS</div>
      </article>
    `;
  }).join('');
}

async function loadCourses() {
  try {
    const { data, res } = await api('/courses');
    state.courses = Array.isArray(data) ? data : [];
    state.coursesError = null;
    state.servedBy = res.headers.get('X-Served-By') || null;
    populateCourseSelect();
    renderCourseList();
    updateEnrollPreview();
    return true;
  } catch (err) {
    state.courses = [];
    state.coursesError = err.message || 'Data mata kuliah gagal dimuat.';
    state.servedBy = null;
    populateCourseSelect();
    renderCourseList();
    updateEnrollPreview();
    return false;
  }
}

function renderRecentTransactions() {
  const container = $('#recent-tx');
  if (state.transactionsError) {
    container.innerHTML = `
      <div class="inline-error">
        <p>${esc(state.transactionsError)}</p>
        <button type="button" class="btn btn-secondary" data-action="retry-transactions">Coba lagi</button>
      </div>
    `;
    return;
  }
  if (!state.transactions.length) {
    container.innerHTML = '<p class="empty-state">Belum ada transaksi tercatat. Proses enrollment di Meja Kerja untuk membuat transaksi pertama.</p>';
    return;
  }
  container.innerHTML = state.transactions.slice(0, 5).map((entry) => `
    <div class="recent-row">
      <span class="tx-time">${esc(formatDateTime(entry.created_at))}</span>
      <span class="stamp stamp-sm ${statusClass(entry.status)}">${esc(entry.status)}</span>
      <span class="tx-kind">${esc(kindLabel(entry.kind))}: ${esc(transactionSummary(entry))}</span>
      <span class="tx-gid" title="${esc(entry.gid)}">${esc(entry.gid)}</span>
    </div>
  `).join('');
}

function renderTransactionList() {
  const container = $('#tx-list');
  const count = $('#tx-count');

  if (state.transactionsError) {
    count.textContent = 'Gagal memuat';
    container.innerHTML = `
      <div class="inline-error">
        <p>${esc(state.transactionsError)}</p>
        <button type="button" class="btn btn-secondary" data-action="retry-transactions">Coba lagi</button>
      </div>
    `;
    return;
  }

  const filter = $('#tx-filter').value;
  const all = state.transactions;
  const list = filter === 'ALL' ? all : all.filter((entry) => entry.status === filter);
  count.textContent = filter === 'ALL'
    ? `${formatNumber(all.length)} transaksi`
    : `${formatNumber(list.length)} dari ${formatNumber(all.length)} transaksi`;

  if (!all.length) {
    container.innerHTML = '<p class="empty-state">Belum ada transaksi tercatat. Transaksi muncul setelah enrollment atau penambahan mata kuliah diproses.</p>';
    return;
  }
  if (!list.length) {
    container.innerHTML = `<p class="empty-state">Tidak ada transaksi berstatus ${esc(filter)}. Pilih Semua status untuk melihat seluruh log.</p>`;
    return;
  }

  container.innerHTML = list.map((entry) => {
    const details = entry.details || {};
    const detailPairs = Object.entries(details).map(([key, value]) => `
      <div>
        <span class="kv-label">${esc(key)}</span>
        <span class="kv-value">${esc(Array.isArray(value) ? value.join(', ') : value)}</span>
      </div>
    `).join('');
    const errorLine = entry.error ? `<p class="tx-error"><strong>Pesan:</strong> ${esc(entry.error)}</p>` : '';
    return `
      <details class="tx-item">
        <summary>
          <span class="tx-time">${esc(formatDateTime(entry.created_at))}</span>
          <span class="tx-kind">${esc(kindLabel(entry.kind))}</span>
          <span class="stamp stamp-sm ${statusClass(entry.status)}">${esc(entry.status)}</span>
          <span class="tx-gid" title="${esc(entry.gid)}">${esc(entry.gid)}</span>
        </summary>
        <div class="tx-detail">
          <div class="kv-grid">
            <div>
              <span class="kv-label">GID</span>
              <span class="kv-value mono">${esc(entry.gid)}</span>
            </div>
            <div>
              <span class="kv-label">Keputusan</span>
              <span class="kv-value">${esc(entry.decision || '-')}</span>
            </div>
            <div>
              <span class="kv-label">Peserta</span>
              <span class="kv-value">${(entry.participants || []).map((name) => `<span class="tag">${esc(name)}</span>`).join(' ')}</span>
            </div>
            <div>
              <span class="kv-label">Diperbarui</span>
              <span class="kv-value">${esc(formatDateTime(entry.updated_at))}</span>
            </div>
            ${detailPairs}
            ${entry.failed_shard ? `
              <div>
                <span class="kv-label">Shard gagal</span>
                <span class="kv-value">${esc(entry.failed_shard)}</span>
              </div>
            ` : ''}
            ${entry.reason ? `
              <div>
                <span class="kv-label">Reason</span>
                <span class="kv-value">${esc(entry.reason)}</span>
              </div>
            ` : ''}
          </div>
          ${errorLine}
        </div>
      </details>
    `;
  }).join('');
}

async function loadTransactions() {
  try {
    const { data } = await api('/transactions?limit=50');
    state.transactions = Array.isArray(data) ? data : [];
    state.transactionsError = null;
  } catch (err) {
    state.transactions = [];
    state.transactionsError = err.message || 'Log transaksi gagal dimuat.';
  }
  renderRecentTransactions();
  renderTransactionList();
  return !state.transactionsError;
}

function renderEnrollSuccess(data) {
  const enrollment = data.enrollment || {};
  const quota = data.quota_remaining || {};
  const quotaText = Object.entries(quota).map(([name, value]) => `${name}: ${value ?? '-'}`).join(', ');
  const title = `Enrollment mahasiswa ${data.student_id} ke ${enrollment.course_code || 'mata kuliah'} ${enrollment.course_name || ''}`.trim();
  $('#enroll-result').innerHTML = `
    <div class="receipt">
      <div class="receipt-head">
        <span class="stamp ok">${esc(data.status || 'COMMITTED')}</span>
        <strong class="receipt-title">${esc(title)}</strong>
      </div>
      <div class="receipt-grid">
        <div>
          <span class="receipt-label">SKS mahasiswa</span>
          <strong>${formatNumber(data.transcript_credits)}</strong>
        </div>
        <div>
          <span class="receipt-label">Sisa kuota</span>
          <strong>${esc(quotaText)}</strong>
        </div>
        <div>
          <span class="receipt-label">Shard mahasiswa</span>
          <strong>${esc(data.shard || '-')}</strong>
        </div>
        <div>
          <span class="receipt-label">Mode</span>
          <strong>2PC, ${esc(data.mode || '2pc')}</strong>
        </div>
      </div>
      <p class="receipt-gid">GID ${esc(data.gid || '-')}</p>
    </div>
  `;
}

function renderEnrollError(data, fallbackMessage) {
  const isAborted = Boolean(data && data.status);
  const stamp = isAborted ? 'ABORTED' : 'GAGAL';
  const title = isAborted ? errorReasonTitle(data.reason) : 'Permintaan tidak terkirim';
  const message = (data && data.error) || fallbackMessage || 'Terjadi kesalahan.';
  const rows = [];
  if (data && data.reason) {
    rows.push(`<div><span class="receipt-label">Reason</span><strong>${esc(data.reason)}</strong></div>`);
  }
  if (data && data.failed_shard) {
    rows.push(`<div><span class="receipt-label">Shard gagal</span><strong>${esc(data.failed_shard)}</strong></div>`);
  }
  if (data && data.status) {
    rows.push(`<div><span class="receipt-label">Status</span><strong>${esc(data.status)}</strong></div>`);
  }
  $('#enroll-result').innerHTML = `
    <div class="receipt is-error">
      <div class="receipt-head">
        <span class="stamp err">${esc(stamp)}</span>
        <strong class="receipt-title">${esc(title)}</strong>
      </div>
      <p class="receipt-message">${esc(message)}</p>
      ${rows.length ? `<div class="receipt-grid">${rows.join('')}</div>` : ''}
      ${data && data.gid ? `<p class="receipt-gid">GID ${esc(data.gid)}</p>` : ''}
    </div>
  `;
}

async function refreshAfterMutation() {
  await Promise.allSettled([
    loadHealthAndStats(),
    loadStudents(),
    loadCourses(),
    loadTransactions(),
  ]);
  if (state.selectedStudentId) {
    await selectStudent(state.selectedStudentId, { keepList: true });
  }
}

function setEnrollBusy(busy) {
  state.enrolling = busy;
  const button = $('#btn-enroll');
  button.textContent = busy ? 'Memproses 2PC...' : 'Proses enrollment (2PC)';
  updateEnrollPreview();
}

async function handleEnrollSubmit(event) {
  event.preventDefault();
  if (state.enrolling) return;
  const studentId = Number($('#enroll-student').value);
  const courseId = Number($('#enroll-course').value);
  if (!studentId || !courseId) return;

  setEnrollBusy(true);
  $('#enroll-result').innerHTML = '<p class="loading-text">Menjalankan 2PC ke seluruh peserta...</p>';
  try {
    const { data } = await api('/enrollments', {
      method: 'POST',
      body: JSON.stringify({ student_id: studentId, course_id: courseId }),
    });
    renderEnrollSuccess(data);
  } catch (err) {
    renderEnrollError(err.data, err.message);
  } finally {
    await refreshAfterMutation();
    setEnrollBusy(false);
  }
}

function showNotice(elementId, message, isError = false) {
  const element = document.getElementById(elementId);
  if (!element) return;
  element.hidden = false;
  element.className = `notice${isError ? ' is-error' : ''}`;
  element.textContent = message;
}

function hideNotice(elementId) {
  const element = document.getElementById(elementId);
  if (!element) return;
  element.hidden = true;
  element.textContent = '';
}

function openDialog(dialogId, firstFieldId) {
  const dialog = document.getElementById(dialogId);
  if (!dialog) return;
  const form = dialog.querySelector('form');
  if (form) form.reset();
  const errorBox = dialog.querySelector('.form-error');
  if (errorBox) {
    errorBox.hidden = true;
    errorBox.textContent = '';
  }
  const submit = dialog.querySelector('button[type="submit"]');
  if (submit) {
    submit.disabled = false;
    submit.textContent = submit.dataset.label || submit.textContent;
  }
  if (dialogId === 'dialog-student') {
    const gpa = $('#student-gpa');
    if (gpa) gpa.value = '3.5';
    hideNotice('notice-mahasiswa');
  }
  if (dialogId === 'dialog-course') {
    hideNotice('notice-kursus');
  }
  if (!dialog.open) dialog.showModal();
  const first = firstFieldId ? document.getElementById(firstFieldId) : null;
  if (first) first.focus();
}

function setFormBusy(form, busy) {
  const submit = form.querySelector('button[type="submit"]');
  if (!submit) return;
  const label = submit.dataset.label || submit.textContent;
  submit.disabled = busy;
  submit.textContent = busy ? 'Menyimpan...' : label;
}

function showFormError(errorBox, message) {
  errorBox.hidden = false;
  errorBox.textContent = message;
}

async function handleStudentSubmit(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const errorBox = $('#student-form-error');
  errorBox.hidden = true;
  if (!form.reportValidity()) return;

  const payload = {
    id: Number($('#student-id').value),
    name: $('#student-name').value.trim(),
    major: $('#student-major').value.trim(),
    gpa: Number($('#student-gpa').value),
  };

  setFormBusy(form, true);
  try {
    const { data } = await api('/students', { method: 'POST', body: JSON.stringify(payload) });
    $('#dialog-student').close();
    await refreshAfterMutation();
    showNotice('notice-mahasiswa', `Mahasiswa ${data.id} ${data.name} tersimpan di ${data.shard} dengan IPK ${formatGpa(data.gpa)}.`);
    await selectStudent(data.id);
  } catch (err) {
    showFormError(errorBox, err.message || 'Mahasiswa gagal disimpan.');
  } finally {
    setFormBusy(form, false);
  }
}

async function handleCourseSubmit(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const errorBox = $('#course-form-error');
  errorBox.hidden = true;
  if (!form.reportValidity()) return;

  const payload = {
    id: Number($('#course-id').value),
    code: $('#course-code').value.trim(),
    name: $('#course-name').value.trim(),
    credits: Number($('#course-credits').value),
    quota: Number($('#course-quota').value),
  };

  setFormBusy(form, true);
  try {
    const { data } = await api('/courses', { method: 'POST', body: JSON.stringify(payload) });
    $('#dialog-course').close();
    await refreshAfterMutation();
    showNotice('notice-kursus', `Mata kuliah ${data.code} ${data.name} ${data.status} di ${(data.replicated_to || []).join(', ')}. GID ${data.gid}.`);
  } catch (err) {
    showFormError(errorBox, err.message || 'Mata kuliah gagal disimpan.');
  } finally {
    setFormBusy(form, false);
  }
}

async function loadAll() {
  setRefreshing(true);
  $('#last-updated').textContent = 'Memuat data...';
  const results = await Promise.allSettled([
    loadHealthAndStats(),
    loadStudents(),
    loadCourses(),
    loadTransactions(),
  ]);
  setRefreshing(false);
  const anySuccess = results.some((result) => result.status === 'fulfilled' && result.value === true);
  if (anySuccess) {
    state.lastUpdated = new Date();
    $('#last-updated').textContent = `Diperbarui ${formatTime(state.lastUpdated)}`;
  } else {
    $('#last-updated').textContent = 'Data tidak dapat dimuat';
  }
}

function bindEvents() {
  $$('.tab-btn').forEach((button) => {
    button.addEventListener('click', () => activateView(button.dataset.view));
    button.addEventListener('keydown', handleTabKeydown);
  });

  $('#btn-theme').addEventListener('click', toggleTheme);
  $('#btn-refresh').addEventListener('click', loadAll);
  $('#btn-all-tx').addEventListener('click', () => activateView('transaksi', true));
  $('#btn-refresh-tx').addEventListener('click', loadTransactions);

  $('#enroll-student').addEventListener('change', updateEnrollPreview);
  $('#enroll-course').addEventListener('change', updateEnrollPreview);
  $('#enroll-form').addEventListener('submit', handleEnrollSubmit);

  $('#student-search').addEventListener('input', renderStudentList);
  $('#student-list').addEventListener('click', (event) => {
    const row = event.target.closest('.student-row');
    if (row) selectStudent(row.dataset.studentId);
  });

  $('#btn-open-student-dialog').addEventListener('click', () => openDialog('dialog-student', 'student-id'));
  $('#btn-open-course-dialog').addEventListener('click', () => openDialog('dialog-course', 'course-id'));
  $('#form-student').addEventListener('submit', handleStudentSubmit);
  $('#form-course').addEventListener('submit', handleCourseSubmit);

  $('#tx-filter').addEventListener('change', renderTransactionList);

  document.addEventListener('click', (event) => {
    const closeButton = event.target.closest('[data-close-dialog]');
    if (closeButton) {
      const dialog = document.getElementById(closeButton.dataset.closeDialog);
      if (dialog && dialog.open) dialog.close();
      return;
    }
    const actionButton = event.target.closest('[data-action]');
    if (!actionButton) return;
    const action = actionButton.dataset.action;
    if (action === 'retry-core') loadHealthAndStats();
    if (action === 'retry-students') loadStudents();
    if (action === 'retry-courses') loadCourses();
    if (action === 'retry-transactions') loadTransactions();
    if (action === 'retry-student') selectStudent(actionButton.dataset.id);
  });
}

initTheme();
document.addEventListener('DOMContentLoaded', () => {
  bindEvents();
  loadAll();
});
