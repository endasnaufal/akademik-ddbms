const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const TERMINAL = new Set(['COMMITTED', 'ABORTED']);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function errText(err) {
  if (err && err.message) return err.message;
  if (err && Array.isArray(err.errors) && err.errors.length > 0) {
    return err.errors.map((e) => e.message).filter(Boolean).join('; ');
  }
  return (err && err.code) || 'kesalahan tidak diketahui';
}

function createTxManager({ shards, logFile }) {
  const byName = new Map(shards.map((shard) => [shard.name, shard]));
  const entries = new Map();
  const inFlight = new Set();
  let recoveryPromise = null;

  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  if (fs.existsSync(logFile)) {
    for (const line of fs.readFileSync(logFile, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        if (entry && typeof entry.gid === 'string') entries.set(entry.gid, entry);
      } catch {
        // Baris terpotong akibat crash, abaikan.
      }
    }
  }

  function persist(entry) {
    entry.updated_at = new Date().toISOString();
    entries.set(entry.gid, entry);
    fs.appendFileSync(logFile, `${JSON.stringify(entry)}\n`);
  }

  function newGid(kind) {
    const prefix = String(kind || 'tx').toLowerCase().replace(/[^a-z0-9]/g, '') || 'tx';
    return `${prefix}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  }

  function quoteGid(gid) {
    if (!/^[a-z0-9_-]+$/i.test(gid)) throw new Error(`gid tidak valid: ${gid}`);
    return `'${gid}'`;
  }

  async function preparedExists(shard, gid) {
    const result = await shard.pool.query(
      `SELECT 1 FROM pg_prepared_xacts WHERE gid = $1 AND database = current_database()`,
      [gid]
    );
    return result.rowCount > 0;
  }

  async function commitPrepared(shardName, gid) {
    const shard = byName.get(shardName);
    if (!shard) return { ok: false, error: `shard ${shardName} tidak dikenal` };
    try {
      if (!(await preparedExists(shard, gid))) return { ok: true };
      await shard.pool.query(`COMMIT PREPARED ${quoteGid(gid)}`);
      return { ok: true };
    } catch (err) {
      if (err.code === '42704') return { ok: true };
      return { ok: false, error: errText(err) };
    }
  }

  async function rollbackPrepared(shardName, gid) {
    const shard = byName.get(shardName);
    if (!shard) return { ok: false, error: `shard ${shardName} tidak dikenal` };
    try {
      if (!(await preparedExists(shard, gid))) return { ok: true };
      await shard.pool.query(`ROLLBACK PREPARED ${quoteGid(gid)}`);
      return { ok: true };
    } catch (err) {
      if (err.code === '42704') return { ok: true };
      return { ok: false, error: errText(err) };
    }
  }

  async function run({ kind = 'tx', participants, details = {} }) {
    const gid = newGid(kind);
    const entry = {
      gid,
      kind,
      status: 'PREPARING',
      participants: participants.map((participant) => participant.shard.name),
      details,
      created_at: new Date().toISOString(),
    };
    inFlight.add(gid);

    try {
      persist(entry);

      const votes = await Promise.all(
        participants.map(async (participant) => {
          const name = participant.shard.name;
          let client;
          try {
            client = await participant.shard.pool.connect();
          } catch (err) {
            return {
              name,
              vote: 'NO',
              error: `koneksi gagal: ${errText(err)}`,
              code: err.code,
              reason: 'SHARD_UNAVAILABLE',
              httpStatus: 503,
            };
          }
          try {
            await client.query('BEGIN');
            await client.query("SET LOCAL lock_timeout = '3000ms'");
            const result = await participant.execute(client);
            await client.query(`PREPARE TRANSACTION ${quoteGid(gid)}`);
            return { name, vote: 'YES', result };
          } catch (err) {
            await client.query('ROLLBACK').catch(() => {});
            return {
              name,
              vote: 'NO',
              error: err.message,
              code: err.code,
              reason: err.reason,
              httpStatus: err.status,
            };
          } finally {
            client.release();
          }
        })
      );

      const results = {};
      for (const vote of votes) {
        if (vote.vote === 'YES') results[vote.name] = vote.result;
      }

      const failed = votes.find((vote) => vote.vote === 'NO');
      if (failed) {
        entry.status = 'ABORTING';
        entry.decision = 'ABORT';
        entry.failed_shard = failed.name;
        entry.error = failed.error;
        entry.reason = failed.reason || entry.reason;
        persist(entry);

        const preparedNames = votes.filter((vote) => vote.vote === 'YES').map((vote) => vote.name);
        const rollbacks = await Promise.all(
          preparedNames.map(async (name) => ({ name, ...(await rollbackPrepared(name, gid)) }))
        );
        const stuck = rollbacks.filter((outcome) => !outcome.ok);

        if (stuck.length === 0) {
          entry.status = 'ABORTED';
          persist(entry);
          return {
            ok: false,
            outcome: 'aborted',
            gid,
            status: 'ABORTED',
            failedShard: failed.name,
            error: failed.error,
            code: failed.code,
            reason: failed.reason,
            httpStatus: failed.httpStatus,
          };
        }

        entry.last_error = stuck
          .map((outcome) => `${outcome.name}: ${outcome.error}`)
          .join('; ');
        persist(entry);
        return {
          ok: false,
          outcome: 'abort-pending',
          gid,
          status: 'ABORTING',
          failedShard: failed.name,
          error: failed.error,
          code: failed.code,
          reason: failed.reason,
          httpStatus: failed.httpStatus,
        };
      }

      entry.status = 'COMMITTING';
      entry.decision = 'COMMIT';
      persist(entry);

      const commitDelay = Number(process.env.COMMIT_DELAY || 0);
      if (commitDelay > 0) await sleep(commitDelay);

      const commits = await Promise.all(
        participants.map(async (participant) => ({
          name: participant.shard.name,
          ...(await commitPrepared(participant.shard.name, gid)),
        }))
      );
      const failedCommits = commits.filter((outcome) => !outcome.ok);

      if (failedCommits.length === 0) {
        entry.status = 'COMMITTED';
        persist(entry);
        return { ok: true, outcome: 'committed', gid, status: 'COMMITTED', results };
      }

      entry.last_error = failedCommits
        .map((outcome) => `${outcome.name}: ${outcome.error}`)
        .join('; ');
      persist(entry);
      return {
        ok: false,
        outcome: 'commit-pending',
        gid,
        status: 'COMMITTING',
        error: 'Fase commit belum selesai di semua peserta; recovery akan melanjutkan',
        failedShards: failedCommits.map((outcome) => outcome.name),
      };
    } finally {
      inFlight.delete(gid);
    }
  }

  async function recoverPending() {
    if (recoveryPromise) return recoveryPromise;

    recoveryPromise = (async () => {
      const summary = { checked: 0, completed: [], pending: [] };

      for (const entry of entries.values()) {
        if (TERMINAL.has(entry.status)) continue;
        if (inFlight.has(entry.gid)) continue;
        summary.checked++;

        if (!entry.decision) {
          entry.decision = 'ABORT';
          entry.status = 'ABORTING';
          entry.reason = entry.reason || 'recovery: transaksi belum diputuskan (presumed abort)';
          persist(entry);
        }

        const decision = entry.decision;
        const action = decision === 'COMMIT' ? commitPrepared : rollbackPrepared;
        const names = entry.participants || [];
        const outcomes = await Promise.all(
          names.map(async (name) => ({ name, ...(await action(name, entry.gid)) }))
        );
        const failed = outcomes.filter((outcome) => !outcome.ok);

        if (failed.length === 0) {
          entry.status = decision === 'COMMIT' ? 'COMMITTED' : 'ABORTED';
          delete entry.last_error;
          persist(entry);
          summary.completed.push(entry.gid);
          console.log(`[tx] recovery ${entry.gid}: ${entry.status}`);
        } else {
          const lastError = failed
            .map((outcome) => `${outcome.name}: ${outcome.error}`)
            .join('; ');
          if (entry.last_error !== lastError) {
            entry.last_error = lastError;
            persist(entry);
          }
          summary.pending.push(entry.gid);
        }
      }

      return summary;
    })().finally(() => {
      recoveryPromise = null;
    });

    return recoveryPromise;
  }

  function list(limit = 20) {
    const n = Math.max(1, Math.min(Number(limit) || 20, 100));
    return [...entries.values()]
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
      .slice(0, n);
  }

  function get(gid) {
    return entries.get(gid);
  }

  function pending() {
    return [...entries.values()].filter((entry) => !TERMINAL.has(entry.status));
  }

  return { run, recoverPending, list, get, pending, logFile };
}

module.exports = { createTxManager };
