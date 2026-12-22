// Parent corpus: baaa40c1b^ (d422c6dc3b60f6c5adc9f285491a38ceedbbcc72), src/server.js.
app.get('/api/needs-you', requireLocalhostOrToken, (req, res) => {
  const db = getDb();
  const has = table => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
  const rows = has('prompts') ? db.prepare('SELECT * FROM prompts ORDER BY project, id').all() : [];
  return res.json({ rows });
});
