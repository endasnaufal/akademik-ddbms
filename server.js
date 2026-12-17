const crypto = require('crypto');
const path = require('path');
const express = require('express');
const { Pool } = require('pg');
const { createTxManager } = require('./tx');

const ALL_SHARDS = [
  { name: 'shard1', port: 25433 },
  { name: 'shard2', port: 25434 },
  { name: 'shard3', port: 25435 },
];

const shardsArg = process.argv.find((arg) => arg.startsWith('--shards='));
const shardCount = Number(
  process.env.SHARD_COUNT || (shardsArg ? shardsArg.split('=')[1] : ALL_SHARDS.length)
);

if (!Number.isInteger(shardCount) || shardCount < 1 || shardCount > ALL_SHARDS.length) {
  console.error(`SHARD_COUNT harus bilangan bulat 1 sampai ${ALL_SHARDS.length}`);
  process.exit(1);
}

const shards = ALL_SHARDS.slice(0, shardCount).map((shard) => {
  const pool = new Pool({
    host: 'localhost',
    port: shard.port,
    user: 'postgres',
    password: 'secret',
    database: 'campus',
    max: 20,
    connectionTimeoutMillis: 2000,
    idleTimeoutMillis: 30000,
    application_name: `akademik-api-${shard.name}`,
  });
  pool.on('error', (err) => {
    console.error(`[${shard.name}] koneksi idle error: ${err.message}`);
  });
  return { ...shard, pool };
});

const tx = createTxManager({
  shards,
  logFile: path.join(__dirname, 'data', 'txlog.jsonl'),
});

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const h = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function enrollError(status, reason, message) {
  const err = new Error(message);
  err.status = status;
  err.reason = reason;
  return err;
}

function parseId(raw) {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) {
    throw httpError(400, 'id harus bilangan bulat positif');
  }
  return id;
}

function round2(value) {
  return Math.round(Number(value) * 100) / 100;
}

function errText(err) {
  if (err && err.message) return err.message;
  if (err && Array.isArray(err.errors) && err.errors.length > 0) {
    return err.errors.map((e) => e.message).filter(Boolean).join('; ');
  }
  return (err && err.code) || 'kesalahan tidak diketahui';
}

function h32(key) {
  return parseInt(
    crypto.createHash('md5').update(String(key)).digest('hex').slice(0, 8),
    16
  );
}

function shardIndexFor(key) {
  return h32(key) % shards.length;
}

function shardFor(key) {
  return shards[shardIndexFor(key)];
}

async function connectShard(shard) {
  try {
    return await shard.pool.connect();
  } catch (err) {
    throw httpError(503, `Shard ${shard.name} tidak dapat dihubungi: ${errText(err)}`);
  }
}

app.get(
  '/health',
  h(async (req, res) => {
    const checks = await Promise.all(
      shards.map(async (shard) => {
        const started = Date.now();
        try {
          await shard.pool.query('SELECT 1');
          return { shard: shard.name, port: shard.port, status: 'up', ms: Date.now() - started };
        } catch (err) {
          return {
            shard: shard.name,
            port: shard.port,
            status: 'down',
            ms: Date.now() - started,
            error: errText(err),
          };
        }
      })
    );
    const allUp = checks.every((check) => check.status === 'up');
    res.status(allUp ? 200 : 503).json({
      ok: allUp,
      shard_count: shardCount,
      shards: checks,
    });
  })
);

app.post(
  '/students',
  h(async (req, res) => {
    const body = req.body || {};
    const id = body.id;
    if (!Number.isInteger(id) || id <= 0) {
      throw httpError(400, 'id harus bilangan bulat positif');
    }
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const major = typeof body.major === 'string' ? body.major.trim() : '';
    if (!name || !major) {
      throw httpError(400, 'name dan major wajib diisi');
    }
    if (typeof body.gpa !== 'undefined' && (typeof body.gpa !== 'number' || !Number.isFinite(body.gpa))) {
      throw httpError(400, 'gpa harus angka 0 sampai 4');
    }
    const gpa = body.gpa === undefined ? 3 : round2(body.gpa);
    if (gpa < 0 || gpa > 4) {
      throw httpError(400, 'gpa harus angka 0 sampai 4');
    }

    const shard = shardFor(id);
    const client = await connectShard(shard);
    try {
      await client.query('BEGIN');
      const inserted = await client.query(
        `INSERT INTO students (id, name, major)
         VALUES ($1, $2, $3)
         RETURNING id, name, major, created_at`,
        [id, name, major]
      );
      const transcript = await client.query(
        `INSERT INTO transcripts (student_id, credits, gpa)
         VALUES ($1, 0, $2)
         RETURNING credits, gpa`,
        [id, gpa]
      );
      await client.query('COMMIT');
      res.status(201).json({
        ...inserted.rows[0],
        credits: Number(transcript.rows[0].credits),
        gpa: Number(transcript.rows[0].gpa),
        shard: shard.name,
      });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      if (err.code === '23505') {
        throw httpError(409, `Mahasiswa dengan id ${id} sudah ada`);
      }
      throw err;
    } finally {
      client.release();
    }
  })
);

app.get(
  '/students',
  h(async (req, res) => {
    let parts;
    try {
      parts = await Promise.all(
        shards.map(async (shard) => {
          const result = await shard.pool.query(
            `SELECT s.id, s.name, s.major, s.created_at, t.credits, t.gpa
             FROM students s
             JOIN transcripts t ON t.student_id = s.id
             ORDER BY s.id`
          );
          return result.rows.map((row) => ({
            ...row,
            credits: Number(row.credits),
            gpa: Number(row.gpa),
            shard: shard.name,
          }));
        })
      );
    } catch (err) {
      throw httpError(503, `Scatter-gather gagal: ${errText(err)}`);
    }

    const rows = parts.flat().sort((a, b) => a.id - b.id);
    res.set('X-Shards-Queried', shards.map((shard) => shard.name).join(','));
    res.json(rows);
  })
);

app.get(
  '/students/:id/enrollments',
  h(async (req, res) => {
    const studentId = parseId(req.params.id);
    const shard = shardFor(studentId);
    let result;
    try {
      result = await shard.pool.query(
        `SELECT e.id, e.student_id, e.course_id, c.code AS course_code, c.name AS course_name,
                c.credits, e.created_at
         FROM enrollments e
         JOIN courses c ON c.id = e.course_id
         WHERE e.student_id = $1
         ORDER BY e.created_at, e.id`,
        [studentId]
      );
    } catch (err) {
      throw httpError(503, `Query enrollment gagal di ${shard.name}: ${errText(err)}`);
    }
    const enrollments = result.rows.map((row) => ({ ...row, credits: Number(row.credits) }));
    res.json({
      student_id: studentId,
      shard: shard.name,
      count: enrollments.length,
      total_credits: enrollments.reduce((sum, row) => sum + row.credits, 0),
      enrollments,
    });
  })
);

app.get(
  '/students/:id',
  h(async (req, res) => {
    const id = parseId(req.params.id);
    const shard = shardFor(id);
    let result;
    try {
      result = await shard.pool.query(
        `SELECT s.id, s.name, s.major, s.created_at, t.credits, t.gpa
         FROM students s
         JOIN transcripts t ON t.student_id = s.id
         WHERE s.id = $1`,
        [id]
      );
    } catch (err) {
      throw httpError(503, `Shard ${shard.name} tidak dapat dihubungi: ${errText(err)}`);
    }
    const row = result.rows[0];
    if (!row) {
      throw httpError(404, `Mahasiswa ${id} tidak ditemukan di ${shard.name}`);
    }
    res.json({
      ...row,
      credits: Number(row.credits),
      gpa: Number(row.gpa),
      shard: shard.name,
      shard_index: shardIndexFor(id),
    });
  })
);

app.post(
  '/courses',
  h(async (req, res) => {
    const body = req.body || {};
    const id = body.id;
    if (!Number.isInteger(id) || id <= 0) {
      throw httpError(400, 'id harus bilangan bulat positif');
    }
    const code = typeof body.code === 'string' ? body.code.trim() : '';
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!code || !name) {
      throw httpError(400, 'code dan name wajib diisi');
    }
    const credits = body.credits;
    if (!Number.isInteger(credits) || credits <= 0) {
      throw httpError(400, 'credits harus bilangan bulat positif');
    }
    const quota = body.quota;
    if (!Number.isInteger(quota) || quota < 0) {
      throw httpError(400, 'quota harus bilangan bulat >= 0');
    }

    const result = await tx.run({
      kind: 'course',
      details: { id, code, name, credits, quota },
      participants: shards.map((shard) => ({
        shard,
        execute: async (client) => {
          const inserted = await client.query(
            `INSERT INTO courses (id, code, name, credits, quota)
             VALUES ($1, $2, $3, $4, $5)
             RETURNING id, code, name, credits, quota`,
            [id, code, name, credits, quota]
          );
          return inserted.rows[0];
        },
      })),
    });

    if (result.ok) {
      return res.status(201).json({
        id,
        code,
        name,
        credits,
        quota,
        replicated_to: shards.map((shard) => shard.name),
        gid: result.gid,
        status: result.status,
      });
    }

    if (result.outcome === 'aborted') {
      if (result.code === '23505') {
        return res.status(409).json({
          error: `Mata kuliah dengan id ${id} atau kode ${code} sudah ada, semua replika tidak diubah`,
          gid: result.gid,
          status: result.status,
        });
      }
      return res.status(503).json({
        error: `Replikasi mata kuliah dibatalkan karena shard ${result.failedShard}: ${result.error}`,
        gid: result.gid,
        status: result.status,
      });
    }

    return res.status(503).json({
      error: result.error,
      gid: result.gid,
      status: result.status,
    });
  })
);

app.get(
  '/courses',
  h(async (req, res) => {
    const order = [...shards];
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }

    const errors = [];
    for (const shard of order) {
      try {
        const result = await shard.pool.query(
          'SELECT id, code, name, credits, quota FROM courses ORDER BY id'
        );
        res.set('X-Served-By', shard.name);
        return res.json(
          result.rows.map((row) => ({ ...row, credits: Number(row.credits), quota: Number(row.quota) }))
        );
      } catch (err) {
        errors.push(`${shard.name}: ${errText(err)}`);
      }
    }

    throw httpError(503, `Semua replika mata kuliah tidak tersedia (${errors.join('; ')})`);
  })
);

app.post(
  '/enrollments',
  h(async (req, res) => {
    const body = req.body || {};
    const studentId = body.student_id;
    const courseId = body.course_id;
    if (!Number.isInteger(studentId) || studentId <= 0) {
      throw httpError(400, 'student_id harus bilangan bulat positif');
    }
    if (!Number.isInteger(courseId) || courseId <= 0) {
      throw httpError(400, 'course_id harus bilangan bulat positif');
    }

    const studentShard = shardFor(studentId);
    const ordered = [studentShard, ...shards.filter((shard) => shard.name !== studentShard.name)];

    const result = await tx.run({
      kind: 'enrollment',
      details: { student_id: studentId, course_id: courseId },
      participants: ordered.map((shard) => ({
        shard,
        execute: async (client) => {
          const isStudentShard = shard.name === studentShard.name;
          if (isStudentShard) {
            const student = await client.query(
              'SELECT id FROM students WHERE id = $1 FOR SHARE',
              [studentId]
            );
            if (student.rowCount === 0) {
              throw enrollError(
                404,
                'STUDENT_NOT_FOUND',
                `Mahasiswa ${studentId} tidak ada di ${shard.name}`
              );
            }
          }

          const course = await client.query(
            'SELECT id, code, name, credits, quota FROM courses WHERE id = $1 FOR UPDATE',
            [courseId]
          );
          if (course.rowCount === 0) {
            throw enrollError(
              404,
              'COURSE_NOT_FOUND',
              `Mata kuliah ${courseId} tidak tersedia di ${shard.name}`
            );
          }
          const chosen = course.rows[0];
          if (Number(chosen.quota) <= 0) {
            throw enrollError(
              409,
              'QUOTA_EXHAUSTED',
              `Kuota mata kuliah ${courseId} habis di ${shard.name}`
            );
          }

          const updated = await client.query(
            'UPDATE courses SET quota = quota - 1 WHERE id = $1 RETURNING quota',
            [courseId]
          );
          const remaining = Number(updated.rows[0].quota);

          if (!isStudentShard) {
            return { quota: remaining };
          }

          let inserted;
          try {
            inserted = await client.query(
              `INSERT INTO enrollments (student_id, course_id)
               VALUES ($1, $2)
               RETURNING id, student_id, course_id, created_at`,
              [studentId, courseId]
            );
          } catch (err) {
            if (err.code === '23505') {
              throw enrollError(
                409,
                'ALREADY_ENROLLED',
                `Mahasiswa ${studentId} sudah terdaftar di mata kuliah ${courseId}`
              );
            }
            throw err;
          }

          const transcript = await client.query(
            'UPDATE transcripts SET credits = credits + $1 WHERE student_id = $2 RETURNING credits',
            [chosen.credits, studentId]
          );
          if (transcript.rowCount === 0) {
            throw enrollError(
              404,
              'STUDENT_NOT_FOUND',
              `Transkrip mahasiswa ${studentId} tidak ditemukan di ${shard.name}`
            );
          }

          return {
            course: {
              id: chosen.id,
              code: chosen.code,
              name: chosen.name,
              credits: Number(chosen.credits),
            },
            enrollment: inserted.rows[0],
            quota: remaining,
            transcript_credits: Number(transcript.rows[0].credits),
          };
        },
      })),
    });

    if (result.ok) {
      const main = result.results[studentShard.name];
      const quotaRemaining = {};
      for (const shard of shards) {
        quotaRemaining[shard.name] = result.results[shard.name]?.quota ?? null;
      }
      return res.status(201).json({
        ok: true,
        gid: result.gid,
        mode: '2pc',
        status: result.status,
        student_id: studentId,
        shard: studentShard.name,
        enrollment: {
          ...main.enrollment,
          course_code: main.course.code,
          course_name: main.course.name,
          credits: main.course.credits,
        },
        transcript_credits: main.transcript_credits,
        quota_remaining: quotaRemaining,
      });
    }

    const status =
      result.httpStatus && result.httpStatus >= 400 && result.httpStatus < 500
        ? result.httpStatus
        : 503;

    return res.status(status).json({
      ok: false,
      error: result.error,
      reason: result.reason || null,
      gid: result.gid,
      status: result.status,
      mode: '2pc',
      student_id: studentId,
      course_id: courseId,
      failed_shard: result.failedShard || null,
      pending: result.outcome === 'abort-pending' || result.outcome === 'commit-pending',
    });
  })
);

app.get(
  '/stats',
  h(async (req, res) => {
    let stats;
    try {
      stats = await Promise.all(
        shards.map(async (shard) => {
          const result = await shard.pool.query(
            `SELECT
               (SELECT count(*) FROM students)::int AS students,
               (SELECT count(*) FROM transcripts)::int AS transcripts,
               (SELECT COALESCE(SUM(credits), 0) FROM transcripts)::int AS total_credits,
               (SELECT count(*) FROM courses)::int AS courses,
               (SELECT count(*) FROM enrollments)::int AS enrollments`
          );
          return {
            shard: shard.name,
            port: shard.port,
            ...result.rows[0],
          };
        })
      );
    } catch (err) {
      throw httpError(503, `Statistik tidak tersedia: ${errText(err)}`);
    }

    res.json({
      shard_count: shards.length,
      shards: stats,
      total_students: stats.reduce((sum, s) => sum + s.students, 0),
      total_enrollments: stats.reduce((sum, s) => sum + s.enrollments, 0),
      total_credits: stats.reduce((sum, s) => sum + s.total_credits, 0),
    });
  })
);

app.get(
  '/total-credits',
  h(async (req, res) => {
    let parts;
    try {
      parts = await Promise.all(
        shards.map(async (shard) => {
          const result = await shard.pool.query(
            `SELECT count(*)::int AS students,
                    COALESCE(SUM(credits), 0)::int AS total_credits,
                    COALESCE(AVG(gpa), 0)::float AS avg_gpa
             FROM transcripts`
          );
          const row = result.rows[0];
          return {
            shard: shard.name,
            students: row.students,
            total_credits: row.total_credits,
            avg_gpa: round2(row.avg_gpa),
          };
        })
      );
    } catch (err) {
      throw httpError(503, `Agregasi lintas shard gagal: ${errText(err)}`);
    }

    const totalStudents = parts.reduce((sum, part) => sum + part.students, 0);
    const totalCredits = parts.reduce((sum, part) => sum + part.total_credits, 0);
    const weightedGpa = parts.reduce((sum, part) => sum + part.avg_gpa * part.students, 0);

    res.set('X-Shards-Queried', shards.map((shard) => shard.name).join(','));
    res.json({
      total_credits: totalCredits,
      total_students: totalStudents,
      average_gpa: totalStudents ? round2(weightedGpa / totalStudents) : 0,
      per_shard: parts,
      shard_count: shards.length,
    });
  })
);

app.get(
  '/transactions/:gid',
  h(async (req, res) => {
    const entry = tx.get(req.params.gid);
    if (!entry) {
      throw httpError(404, `Transaksi ${req.params.gid} tidak ditemukan`);
    }
    res.json(entry);
  })
);

app.get(
  '/transactions',
  h(async (req, res) => {
    const limit = Math.min(Number(req.query.limit) || 20, 100);
    res.json(tx.list(limit));
  })
);

app.use((req, res) => {
  res.status(404).json({ error: 'Endpoint tidak ditemukan' });
});

app.use((err, req, res, next) => {
  if (!err.status || err.status >= 500) {
    console.error(err);
  }
  res.status(err.status || 500).json({ error: err.message || 'Internal server error' });
});

const PORT = Number(process.env.PORT || 3000);
const RECOVERY_INTERVAL_MS = Number(process.env.RECOVERY_INTERVAL_MS || 5000);
const AUTO_RECOVER = process.env.AUTO_RECOVER !== '0';
let server;
let recoveryTimer;

async function start() {
  if (AUTO_RECOVER) {
    const recovery = await tx.recoverPending();
    if (recovery.checked > 0) {
      console.log(
        `[tx] recovery saat startup: ${recovery.completed.length} selesai, ${recovery.pending.length} tertunda`
      );
    }
  } else {
    const pendingCount = tx.pending().length;
    if (pendingCount > 0) {
      console.log(
        `[tx] AUTO_RECOVER=0: ${pendingCount} transaksi tertunda dibiarkan untuk ditangani manual`
      );
    }
  }

  server = app.listen(PORT, '127.0.0.1', () => {
    const names = shards.map((shard) => shard.name).join(', ');
    console.log(`API berjalan di http://localhost:${PORT} (${shardCount} shard aktif: ${names})`);
  });

  if (AUTO_RECOVER) {
    recoveryTimer = setInterval(async () => {
      try {
        const result = await tx.recoverPending();
        if (result.completed.length > 0) {
          console.log(`[tx] recovery berkala selesai: ${result.completed.join(', ')}`);
        }
      } catch (err) {
        console.error('[tx] recovery berkala error:', err.message);
      }
    }, RECOVERY_INTERVAL_MS);
  }
}

start().catch((err) => {
  console.error('Gagal memulai server:', err);
  process.exit(1);
});

async function shutdown() {
  if (recoveryTimer) clearInterval(recoveryTimer);
  if (server) server.close();
  await Promise.all(shards.map((shard) => shard.pool.end().catch(() => {})));
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
