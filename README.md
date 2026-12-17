# Sistem Informasi Akademik Terdistribusi (DDBMS)

Aplikasi web akademik sederhana dengan tiga shard PostgreSQL. Data mahasiswa, transkrip, dan enrollment difragmentasi secara horizontal dengan hash dan co-location, tabel mata kuliah direplikasi penuh ke semua shard, query global memakai scatter-gather, total SKS dan rata-rata IPK dihitung dengan agregasi lintas shard, dan pengambilan mata kuliah (enrollment) memakai Two-Phase Commit (2PC) dengan recovery otomatis.

## Arsitektur

```
                       +---------------------------+
                       |  Express API  :3000       |
                       |  server.js + tx.js        |
                       +-----+-------+-------+-----+
                             |       |       |
                  +----------+   +---+---+   +----------+
                  |              |       |              |
             shard1            shard2              shard3
           :25433              :25434              :25435
        (PostgreSQL 16)     (PostgreSQL 16)     (PostgreSQL 16)
```

| Tabel | Strategi | Kunci shard | Alasan |
|---|---|---|---|
| `students` | Fragmentasi horizontal (hash) | `id` | Data mahasiswa tumbuh horizontal dan query umum berdasarkan id |
| `transcripts` | Fragmentasi horizontal, co-located | `student_id` | SKS dan IPK selalu diakses bersama mahasiswa; update transkrip lokal tanpa koordinasi |
| `enrollments` | Fragmentasi horizontal, co-located | `student_id` | Enrollment milik satu mahasiswa; JOIN dengan `courses` berjalan lokal karena `courses` tersedia di setiap shard |
| `courses` | Replikasi penuh melalui 2PC | semua shard | Tabel referensi kecil, jarang berubah, sering dibaca, dan dibutuhkan setiap shard untuk JOIN serta pengecekan kuota |

Fungsi hash: `h32(id) = parseInt(MD5(String(id)).slice(0, 8), 16)`, lalu indeks shard = `h32(id) mod N`, dengan `N` adalah jumlah shard aktif. Dengan 3 shard: id 7 dan 10 di shard1, id 1 di shard2, id 2 di shard3.

## Struktur proyek

```
akademik-ddbms/
├── db/
│   └── init.sql              # skema tabel, dijalankan saat volume pertama kali dibuat
├── data/
│   └── txlog.jsonl           # log koordinator 2PC (dibuat otomatis, tidak di-commit)
├── bench/
│   ├── run-benchmark.ps1     # benchmark 1, 2, dan 3 shard secara otomatis
│   ├── summarize.js          # mengubah hasil mentah menjadi summary.json
│   ├── summary.json          # ringkasan hasil benchmark
│   └── results-*.txt         # hasil mentah autocannon (tidak di-commit)
├── server.js                 # API Express dan logika shard
├── tx.js                     # koordinator 2PC, prepared transaction, recovery
├── seed.js                   # membuat 100 mahasiswa
├── docker-compose.yml        # tiga container PostgreSQL 16
├── package.json
└── README.md
```

## Prasyarat

- Docker Desktop dengan Docker Engine berjalan
- Node.js 18 atau lebih baru (diuji pada Node.js 22.20.0)
- PowerShell untuk skrip benchmark, atau menjalankan perintahnya satu per satu

## Menjalankan

Jalankan dari folder `akademik-ddbms`:

```powershell
docker compose up -d
npm install
node server.js
```

Buka terminal lain untuk mengisi data awal dan memeriksa API:

```powershell
node seed.js
curl.exe -s http://localhost:3000/health
```

`node seed.js` membuat 100 mahasiswa (id 1 sampai 100) beserta transkrip dengan SKS 0 dan IPK bervariasi 3,00 sampai 4,00. Untuk jumlah lain, kirim jumlah sebagai argumen, misalnya `node seed.js 250`.

Di Windows PowerShell, gunakan `curl.exe`, bukan `curl`, karena `curl` adalah alias untuk `Invoke-WebRequest`. Untuk mengirim JSON dengan `curl.exe`, pipe JSON ke `-d "@-"` agar tanda kutip tidak rusak oleh PowerShell:

```powershell
'{"id":1,"code":"IF101","name":"Pemrograman Dasar","credits":3,"quota":40}' | curl.exe -s -X POST http://localhost:3000/courses -H "Content-Type: application/json" -d "@-"
```

## Endpoint

| Method | Path | Keterangan |
|---|---|---|
| GET | `/health` | Status koneksi setiap shard aktif |
| POST | `/students` | Tambah mahasiswa dan transkripnya di shard hasil hash |
| GET | `/students/:id` | Query satu shard berdasarkan shard key |
| GET | `/students` | Scatter-gather ke semua shard |
| POST | `/courses` | Tulis mata kuliah ke semua replika, atomik dengan 2PC |
| GET | `/courses` | Baca mata kuliah dari satu replika acak, dengan failover |
| POST | `/enrollments` | Enrollment mahasiswa ke mata kuliah melalui 2PC lintas shard |
| GET | `/students/:id/enrollments` | Daftar enrollment mahasiswa beserta mata kuliah (JOIN lokal) |
| GET | `/stats` | Sebaran data dan SKS per shard |
| GET | `/total-credits` | Agregasi map-reduce total SKS dan rata-rata IPK lintas shard |
| GET | `/transactions` | Riwayat log koordinator (`?limit=20`, maksimal 100) |
| GET | `/transactions/:gid` | Status satu transaksi berdasarkan GID |

### Contoh permintaan

```powershell
# Query satu shard
curl.exe -s http://localhost:3000/students/7

# Scatter-gather
curl.exe -s http://localhost:3000/students

# Tambah mahasiswa (hash ke satu shard)
'{"id":101,"name":"Mahasiswa101","major":"Informatika","gpa":3.5}' | curl.exe -s -X POST http://localhost:3000/students -H "Content-Type: application/json" -d "@-"

# Tambah mata kuliah (2PC ke semua replika)
'{"id":1,"code":"IF101","name":"Pemrograman Dasar","credits":3,"quota":40}' | curl.exe -s -X POST http://localhost:3000/courses -H "Content-Type: application/json" -d "@-"

# Enrollment mahasiswa ke mata kuliah (2PC lintas shard)
'{"student_id":7,"course_id":1}' | curl.exe -s -X POST http://localhost:3000/enrollments -H "Content-Type: application/json" -d "@-"

# Enrollment milik satu mahasiswa (JOIN lokal dengan courses)
curl.exe -s http://localhost:3000/students/7/enrollments

# Agregasi lintas shard
curl.exe -s http://localhost:3000/total-credits
```

## Two-Phase Commit dan recovery

- `courses` ditulis ke semua shard lewat `POST /courses`. Fase prepare menjalankan `PREPARE TRANSACTION` di setiap shard; jika semua peserta memberi suara YES, koordinator mencatat keputusan `COMMIT` ke `data/txlog.jsonl`, lalu menjalankan `COMMIT PREPARED` di semua peserta. Jika ada peserta yang memberi suara NO, peserta lain yang sudah siap di-rollback dengan `ROLLBACK PREPARED`.
- `POST /enrollments` memakai 2PC dengan tiga peserta. Shard pemilik mahasiswa memeriksa mahasiswa, menyisipkan baris `enrollments`, dan menambah SKS di `transcripts`. Setiap shard (termasuk shard mahasiswa) mengunci baris `courses` dengan `FOR UPDATE`, memeriksa kuota, dan mengurangi kuota satu. Jika salah satu gagal (kuota habis, sudah terdaftar, mahasiswa atau mata kuliah tidak ditemukan), semua peserta membatalkan sehingga tidak ada kuota atau SKS yang berubah sebagian.
- Alasan penolakan dikembalikan di field `reason`: `STUDENT_NOT_FOUND` dan `COURSE_NOT_FOUND` (HTTP 404), `QUOTA_EXHAUSTED` dan `ALREADY_ENROLLED` (HTTP 409), serta `SHARD_UNAVAILABLE` (HTTP 503) bila ada shard yang tidak dapat dihubungi.
- Sebelum fase commit, keputusan transaksi ditulis lebih dulu ke `data/txlog.jsonl` (append-only). Jika koordinator berhenti di antara keputusan `COMMIT` dan `COMMIT PREPARED`, recovery saat startup dan recovery berkala membaca log lalu menyelesaikan transaksi. Transaksi yang belum memiliki keputusan dianggap batal (presumed abort).
- Transaksi yang belum selesai terlihat di `pg_prepared_xacts` pada shard yang bersangkutan.

### Simulasi koordinator mati saat commit

1. Jalankan API dengan jeda 15 detik antara keputusan `COMMIT` dan `COMMIT PREPARED`:

   ```powershell
   $env:COMMIT_DELAY = "15000"
   node server.js
   ```

2. Di terminal lain, kirim enrollment mahasiswa 2 (shard3) ke mata kuliah 3:

   ```powershell
   '{"student_id":2,"course_id":3}' | curl.exe -s -X POST http://localhost:3000/enrollments -H "Content-Type: application/json" -d "@-"
   ```

3. Hentikan server dengan `Ctrl+C` saat permintaan masih menunggu. Periksa prepared transaction di ketiga shard:

   ```powershell
   docker compose exec shard1 psql -U postgres -d campus -c "SELECT gid, prepared, owner, database FROM pg_prepared_xacts;"
   docker compose exec shard2 psql -U postgres -d campus -c "SELECT gid, prepared, owner, database FROM pg_prepared_xacts;"
   docker compose exec shard3 psql -U postgres -d campus -c "SELECT gid, prepared, owner, database FROM pg_prepared_xacts;"
   ```

4. Hapus `COMMIT_DELAY`, jalankan `node server.js` kembali, lalu cek `GET /transactions?limit=5`, `GET /students/2`, `GET /courses`, dan `GET /total-credits`. Log server akan menampilkan `[tx] recovery <gid>: COMMITTED` dan `pg_prepared_xacts` kembali kosong.

Untuk menjalankan recovery secara manual tanpa auto-recovery, jalankan API dengan `AUTO_RECOVER=0` lalu selesaikan prepared transaction dengan `COMMIT PREPARED '<gid>'` atau `ROLLBACK PREPARED '<gid>'` di shard terkait.

### Simulasi kegagalan shard

```powershell
docker compose stop shard2
# /health mengembalikan HTTP 503; endpoint yang membutuhkan shard2 juga 503;
# GET /courses tetap 200 dari replika hidup; POST /courses dan enrollment lintas shard dibatalkan.
docker compose start shard2
```

## Konfigurasi

| Variabel | Default | Fungsi |
|---|---|---|
| `PORT` | `3000` | Port API Express |
| `SHARD_COUNT` atau `--shards=N` | `3` | Jumlah shard aktif (1 sampai 3) |
| `COMMIT_DELAY` | `0` | Jeda (ms) antara keputusan COMMIT dan COMMIT PREPARED, untuk simulasi crash koordinator |
| `AUTO_RECOVER` | `1` | Isi `0` untuk menonaktifkan recovery otomatis |
| `RECOVERY_INTERVAL_MS` | `5000` | Interval recovery berkala (ms) |
| `API_BASE` | `http://localhost:3000` | Alamat API yang dipakai `seed.js` |

Contoh menjalankan dengan dua shard:

```powershell
node server.js --shards=2
```

## Port dan kredensial

| Komponen | Host | Container |
|---|---|---|
| API Express | 3000 | - |
| shard1 PostgreSQL | 25433 | 5432 |
| shard2 PostgreSQL | 25434 | 5432 |
| shard3 PostgreSQL | 25435 | 5432 |

Semua shard memakai user `postgres`, password `secret`, dan database `campus`. Container: `akademik-shard1`, `akademik-shard2`, `akademik-shard3`.

## Perintah berguna

```powershell
docker compose ps
docker compose exec shard1 psql -U postgres -d campus -c "\dt"
docker compose exec shard1 psql -U postgres -d campus -c "SHOW max_prepared_transactions;"
docker compose exec shard1 psql -U postgres -d campus -c "SELECT * FROM pg_prepared_xacts;"
docker compose logs -f shard1
```

## Reset data

`db/init.sql` hanya dijalankan saat volume masih kosong. Untuk mengulang dari awal:

```powershell
docker compose down -v
docker compose up -d
```

Hapus juga `data/txlog.jsonl` jika ingin membersihkan riwayat transaksi.

## Benchmark (autocannon)

Autocannon terpasang sebagai devDependency (`npm install`). Skrip berikut menjalankan seluruh skenario 1, 2, dan 3 shard secara otomatis: reset container dan data, seed 100 mahasiswa, tambah 4 mata kuliah, lalu `npx autocannon -c 20 -d 15` pada `/students/7`, `/students`, dan `/courses`.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File bench\run-benchmark.ps1
```

Hasil mentah setiap run tersimpan di `bench\results-<N>shard-<endpoint>.txt`, log API dan seed di `bench\logs\`, dan ringkasan di `bench\summary.json`. Untuk membuat ulang ringkasan dari hasil mentah:

```powershell
node bench\summarize.js
```

Hasil pengukuran (20 koneksi, 15 detik, Node.js 22.20.0, PostgreSQL 16.16, autocannon 9.0.0, 0 error):

| Konfigurasi | Endpoint | Requests/sec | Latency avg (ms) | Latency p99 (ms) |
|---|---|---|---|---|
| 1 shard | `/students/7` | 790,20 | 24,81 | 58 |
| 1 shard | `/students` | 464,14 | 42,60 | 83 |
| 1 shard | `/courses` | 1175,87 | 16,51 | 33 |
| 2 shard | `/students/7` | 685,00 | 28,69 | 75 |
| 2 shard | `/students` | 358,07 | 55,29 | 125 |
| 2 shard | `/courses` | 938,20 | 20,80 | 47 |
| 3 shard | `/students/7` | 787,94 | 24,88 | 52 |
| 3 shard | `/students` | 331,94 | 59,71 | 119 |
| 3 shard | `/courses` | 1178,74 | 16,45 | 30 |

Catatan: untuk konfigurasi 1 dan 2 shard, data di-seed melalui API sehingga hanya masuk ke shard aktif sesuai `SHARD_COUNT` atau `--shards=N`. Setelah benchmark selesai, data berada pada kondisi 3 shard (100 mahasiswa, 4 mata kuliah). Pada run ini konfigurasi 2 shard lebih rendah dari 1 dan 3 shard; selisih tersebut konsisten dengan variasi run dan pemilihan replika acak pada `/courses`, sedangkan `/students` memang melambat seiring bertambahnya shard karena scatter-gather harus menunggu semua shard.

## Troubleshooting

- **Port 3000 sudah dipakai**: cari prosesnya dengan `Get-NetTCPConnection -LocalPort 3000 -State Listen`, lalu hentikan proses tersebut atau jalankan API dengan `$env:PORT = "3001"`.
- **Container tidak sehat**: cek `docker compose ps` dan `docker compose logs shard1`. Pastikan Docker Desktop sudah berjalan dan port 25433 sampai 25435 tidak dipakai proses lain.
- **Prepared transaction menggantung**: jalankan ulang API agar recovery menyelesaikan transaksi, atau selesaikan manual dengan `COMMIT PREPARED '<gid>'` / `ROLLBACK PREPARED '<gid>'` di shard yang tercantum pada `pg_prepared_xacts`.
- **Perubahan skema tidak terbaca**: `db/init.sql` hanya dijalankan pada volume kosong. Jalankan `docker compose down -v` lalu `docker compose up -d`.
- **PowerShell menolak skrip benchmark**: gunakan `powershell -NoProfile -ExecutionPolicy Bypass -File bench\run-benchmark.ps1` seperti pada contoh di atas.

## Batasan

API Express berperan sebagai koordinator tunggal. Jika API mati, permintaan berhenti sampai API dijalankan kembali, tetapi keputusan transaksi yang sudah tercatat di `data/txlog.jsonl` tidak hilang dan diselesaikan oleh recovery. Untuk produksi, koordinator dan log perlu direplikasi.
