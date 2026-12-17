const base = process.env.API_BASE || 'http://localhost:3000';
const total = Number(process.argv[2] || 100);
const majors = ['Informatika', 'Sistem Informasi', 'Teknik Komputer', 'Sains Data'];

(async () => {
  let ok = 0;
  let gagal = 0;

  for (let i = 1; i <= total; i++) {
    const response = await fetch(`${base}/students`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: i,
        name: `Mahasiswa${i}`,
        major: majors[(i - 1) % majors.length],
        gpa: 3 + (i % 5) * 0.25,
      }),
    });

    if (response.ok) {
      ok++;
    } else {
      gagal++;
      console.log(`id ${i} gagal: ${response.status} ${await response.text()}`);
    }
  }

  console.log(`Seed selesai: ${ok} berhasil, ${gagal} gagal`);

  const stats = await fetch(`${base}/stats`).then((response) => response.json());
  console.log(
    `Sebaran: ${stats.shards.map((s) => `${s.shard} ${s.students} mahasiswa`).join(', ')}`
  );
  console.log(`Total mahasiswa: ${stats.total_students}, total credits: ${stats.total_credits}`);
})().catch((err) => {
  console.error('Seed gagal:', err.message);
  process.exit(1);
});
