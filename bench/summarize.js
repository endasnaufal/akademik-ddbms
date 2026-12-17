// Membaca bench/results-<N>shard-<endpoint>.txt dan menulis bench/summary.json.
// Jalankan dari folder proyek: node bench/summarize.js
const fs = require('fs');
const path = require('path');

const BENCH_DIR = __dirname;
const CONFIGS = [1, 2, 3];
const ENDPOINTS = [
  { key: 'students-7', path: '/students/7' },
  { key: 'students', path: '/students' },
  { key: 'courses', path: '/courses' },
];

function num(raw) {
  let s = String(raw).trim();
  if (s.includes(',') && s.includes('.')) {
    if (s.lastIndexOf(',') > s.lastIndexOf('.')) {
      s = s.replace(/\./g, '').replace(',', '.');
    } else {
      s = s.replace(/,/g, '');
    }
  } else if (s.includes(',')) {
    s = s.replace(',', '.');
  }
  return parseFloat(s);
}

function ms(raw) {
  return num(raw.replace('ms', '').trim());
}

// Kolom Req/Sec memakai format angka locale id-ID: titik = pemisah ribuan, koma = desimal.
function reqNum(raw) {
  let s = String(raw).trim();
  if (s.includes(',')) {
    s = s.replace(/\./g, '').replace(',', '.');
  } else if (/^\d{1,3}(\.\d{3})+$/.test(s)) {
    s = s.replace(/\./g, '');
  }
  return parseFloat(s);
}

function parseFile(file) {
  const text = fs.readFileSync(file, 'utf8');
  const res = {};
  for (const line of text.split(/\r?\n/)) {
    if (line.includes('│ Latency │')) {
      const cols = line.trim().split('│').map((c) => c.trim()).filter(Boolean);
      // cols: ['Latency', '2.5%', '50%', '97.5%', '99%', 'Avg', 'Stdev', 'Max']
      const vals = cols.slice(1);
      res.lat_p99 = ms(vals[3]);
      res.lat_avg = ms(vals[4]);
      res.lat_p50 = ms(vals[1]);
      res.lat_p97_5 = ms(vals[2]);
      res.lat_max = ms(vals[6]);
    }
    if (line.includes('│ Req/Sec')) {
      const cols = line.trim().split('│').map((c) => c.trim()).filter(Boolean);
      // cols: ['Req/Sec', '1%', '2.5%', '50%', '97.5%', 'Avg', 'Stdev', 'Min']
      const vals = cols.slice(1);
      res.req_avg = reqNum(vals[4]);
      res.req_stdev = reqNum(vals[5]);
      res.req_min = reqNum(vals[6]);
      res.req_p1 = reqNum(vals[0]);
      res.req_p50 = reqNum(vals[2]);
      res.req_p97_5 = reqNum(vals[3]);
    }
    if (line.includes('│ Bytes/Sec')) {
      const cols = line.trim().split('│').map((c) => c.trim()).filter(Boolean);
      res.bytes_avg = cols[5];
    }
    const total = line.match(/([\d.,]+k?)\s+requests in\s+([\d.,]+)s,\s+(.+?)\s+read/);
    if (total) {
      res.total_str = total[1];
      res.duration = num(total[2]);
      res.read = total[3];
    }
    if (/errors|timeout/i.test(line)) {
      if (!res.notes) res.notes = [];
      res.notes.push(line.trim());
    }
  }
  return res;
}

const rows = [];
for (const config of CONFIGS) {
  for (const endpoint of ENDPOINTS) {
    const file = path.join(BENCH_DIR, `results-${config}shard-${endpoint.key}.txt`);
    if (!fs.existsSync(file)) {
      console.error(`File tidak ditemukan: ${file}`);
      process.exit(1);
    }
    const row = parseFile(file);
    row.config = config;
    row.key = endpoint.key;
    row.path = endpoint.path;
    rows.push(row);
  }
}

fs.writeFileSync(path.join(BENCH_DIR, 'summary.json'), `${JSON.stringify(rows, null, 2)}\n`);
console.log('Ringkasan benchmark ditulis ke bench/summary.json');
for (const r of rows) {
  console.log(
    `${r.config} shard  ${r.path.padEnd(14)} ${String(r.req_avg).padStart(8)} req/s  ` +
      `avg ${String(r.lat_avg).padStart(6)} ms  p99 ${String(r.lat_p99).padStart(5)} ms`
  );
}
