import { sourceIdentity } from './source-identity.js';

export const LEDGER_SCHEMA_VERSION = 6;

const money = name => `${name} INTEGER NOT NULL CHECK(typeof(${name})='integer' AND abs(${name})<=9007199254740991)`;

export function migrateLedger(db, publishMigration = null) {
  db.pragma('foreign_keys = ON');
  db.transaction(() => {
    const version = db.pragma('user_version', { simple: true });
    if (version > LEDGER_SCHEMA_VERSION) throw new Error('Ledger schema is newer than this application');
    if (version >= 1) return;
    db.exec(`
      CREATE TABLE ledger_migrations(version INTEGER PRIMARY KEY);
      CREATE TABLE ledger_sources(
        id TEXT PRIMARY KEY, vendor TEXT NOT NULL, display_name TEXT,
        credential_ref TEXT CHECK(credential_ref IS NULL OR (json_valid(credential_ref) AND json_type(credential_ref)='object')),
        vendor_account TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
        connection_ok INTEGER NOT NULL DEFAULT 0, resources_ok INTEGER NOT NULL DEFAULT 0,
        billing_ok INTEGER NOT NULL DEFAULT 0, last_run TEXT, last_success TEXT, last_error TEXT,
        lease_owner TEXT, lease_expiry TEXT, is_fixture INTEGER NOT NULL DEFAULT 0 CHECK(is_fixture IN (0,1))
      );
      CREATE TABLE ledger_raw(id INTEGER PRIMARY KEY, source_id TEXT NOT NULL REFERENCES ledger_sources(id),
        payload TEXT NOT NULL CHECK(json_valid(payload)), recorded_on TEXT NOT NULL, expires_on TEXT NOT NULL);
      CREATE TABLE ledger_entries(
        id INTEGER PRIMARY KEY, source_id TEXT NOT NULL REFERENCES ledger_sources(id),
        vendor TEXT NOT NULL, vendor_account TEXT NOT NULL, vendor_resource_id TEXT, vendor_resource_name TEXT,
        external_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('charge','revenue','credit','refund','fee')),
        against_kind TEXT CHECK(against_kind IN ('charge','revenue','fee')), service TEXT NOT NULL DEFAULT '',
        category TEXT NOT NULL DEFAULT '', period_start TEXT NOT NULL, period_end TEXT NOT NULL,
        quantity TEXT, unit TEXT, ${money('amount_minor')}, currency TEXT NOT NULL CHECK(length(currency)=3),
        basis TEXT NOT NULL CHECK(basis IN ('billed','effective')),
        amount_fidelity TEXT NOT NULL CHECK(amount_fidelity IN ('invoice','metered','estimated','expected','manual')),
        amount_field TEXT NOT NULL, finality TEXT NOT NULL CHECK(finality IN ('final','provisional','unknown')),
        rate_version TEXT, superseded_by INTEGER REFERENCES ledger_entries(id) ON DELETE SET NULL,
        import_run_id TEXT, raw_ref INTEGER REFERENCES ledger_raw(id), import_period TEXT NOT NULL,
        event_id TEXT, overlap_rank INTEGER NOT NULL DEFAULT 0, duplicate_of INTEGER REFERENCES ledger_entries(id) ON DELETE SET NULL,
        allocation_spec TEXT, unallocated_reason TEXT,
        UNIQUE(source_id,external_id,basis), CHECK(period_end>period_start),
        CHECK((kind IN ('credit','refund') AND amount_minor<=0 AND against_kind IS NOT NULL)
          OR (kind IN ('charge','revenue','fee') AND amount_minor>=0)),
        CHECK(amount_fidelity!='metered' OR rate_version IS NOT NULL),
        CHECK(amount_fidelity!='expected' OR finality='unknown')
      );
      CREATE INDEX ledger_entry_scope ON ledger_entries(vendor,vendor_account,currency,period_start,period_end,basis);
      CREATE INDEX ledger_entry_event ON ledger_entries(event_id);
      CREATE TABLE ledger_project_map(vendor TEXT NOT NULL, vendor_resource_id TEXT NOT NULL,
        orbit_project TEXT NOT NULL, confidence TEXT NOT NULL CHECK(confidence IN ('setting','name_match','user','metadata')),
        PRIMARY KEY(vendor,vendor_resource_id,orbit_project));
      CREATE TABLE ledger_allocation_rules(id TEXT PRIMARY KEY, vendor TEXT NOT NULL, vendor_resource_id TEXT,
        service TEXT, basis TEXT NOT NULL CHECK(basis IN ('assign','even','metric','overhead')), metric_name TEXT,
        metric_version TEXT, projects TEXT NOT NULL, date_start TEXT, date_end TEXT, version TEXT NOT NULL);
      CREATE TABLE ledger_allocations(id INTEGER PRIMARY KEY, entry_id INTEGER NOT NULL REFERENCES ledger_entries(id) ON DELETE CASCADE,
        orbit_project TEXT NOT NULL, ${money('amount_minor')},
        allocation_fidelity TEXT NOT NULL CHECK(allocation_fidelity IN ('vendor','rule')),
        rule_id TEXT REFERENCES ledger_allocation_rules(id) ON DELETE SET NULL, basis_metric TEXT, basis_version TEXT,
        residual INTEGER NOT NULL CHECK(residual IN (0,1)), UNIQUE(entry_id,orbit_project));
      CREATE TABLE ledger_coverage(source_id TEXT NOT NULL REFERENCES ledger_sources(id), period TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('complete','partial','not_imported')), import_run_id TEXT,
        PRIMARY KEY(source_id,period));
      CREATE TABLE ledger_subscriptions(id TEXT PRIMARY KEY, vendor TEXT NOT NULL, vendor_account TEXT NOT NULL,
        ${money('amount_minor')}, currency TEXT NOT NULL, start_date TEXT NOT NULL, cadence TEXT NOT NULL
          CHECK(cadence IN ('daily','weekly','monthly','yearly')), project TEXT NOT NULL DEFAULT 'Overhead',
        category TEXT NOT NULL DEFAULT 'subscription', cancelled_from TEXT, CHECK(amount_minor>=0));
      CREATE TABLE ledger_subscription_occurrences(subscription_id TEXT NOT NULL REFERENCES ledger_subscriptions(id),
        period_start TEXT NOT NULL, period_end TEXT NOT NULL, entry_id INTEGER NOT NULL REFERENCES ledger_entries(id),
        superseded_by INTEGER REFERENCES ledger_entries(id) ON DELETE SET NULL, PRIMARY KEY(subscription_id,period_start));
      CREATE TABLE ledger_daily_rollup(day TEXT NOT NULL, orbit_project TEXT NOT NULL, vendor TEXT NOT NULL,
        category TEXT NOT NULL, kind TEXT NOT NULL, currency TEXT NOT NULL, basis TEXT NOT NULL,
        ${money('amount_minor')}, ${money('unallocated_minor')}, ${money('estimated_amount_minor')},
        ${money('estimated_attribution_minor')}, ${money('confirmed_minor')}, ${money('net_minor')},
        PRIMARY KEY(day,orbit_project,vendor,category,kind,currency,basis));
      CREATE TABLE ledger_reconciliation(vendor TEXT NOT NULL,vendor_account TEXT NOT NULL,currency TEXT NOT NULL,
        period_start TEXT NOT NULL,period_end TEXT NOT NULL,basis TEXT NOT NULL,
        ${money('entry_minor')},${money('allocation_minor')},${money('unallocated_minor')},${money('drift_minor')},
        ok INTEGER NOT NULL, PRIMARY KEY(vendor,vendor_account,currency,period_start,period_end,basis));
      INSERT INTO ledger_migrations VALUES(1);
      PRAGMA user_version=1;
    `);
  }).immediate();
  if (db.pragma('user_version', { simple: true }) === 1) {
    // Rebuild only the cadence CHECK; recorded occurrences keep their FK and ids.
    db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        if (db.pragma('user_version', { simple: true }) >= 2) return;
        db.exec(`CREATE TABLE ledger_subscriptions_v2(id TEXT PRIMARY KEY, vendor TEXT NOT NULL, vendor_account TEXT NOT NULL,
          ${money('amount_minor')}, currency TEXT NOT NULL, start_date TEXT NOT NULL, cadence TEXT NOT NULL
          CHECK(cadence IN ('daily','weekly','monthly','yearly','once')), project TEXT NOT NULL DEFAULT 'Overhead',
          category TEXT NOT NULL DEFAULT 'subscription', cancelled_from TEXT, CHECK(amount_minor>=0));
          INSERT INTO ledger_subscriptions_v2 SELECT * FROM ledger_subscriptions;
          DROP TABLE ledger_subscriptions;
          ALTER TABLE ledger_subscriptions_v2 RENAME TO ledger_subscriptions;
          ALTER TABLE ledger_sources ADD COLUMN last_scheduled_day TEXT;
          ALTER TABLE ledger_sources ADD COLUMN test_result TEXT;
          UPDATE ledger_sources SET enabled=0 WHERE is_fixture=1;
          CREATE TRIGGER ledger_fixture_insert BEFORE INSERT ON ledger_sources
            WHEN NEW.is_fixture=1 AND NEW.enabled=1 BEGIN SELECT RAISE(ABORT,'Fixture source cannot be enabled live'); END;
          CREATE TRIGGER ledger_fixture_enable BEFORE UPDATE ON ledger_sources
            WHEN NEW.is_fixture=1 AND NEW.enabled=1 BEGIN SELECT RAISE(ABORT,'Fixture source cannot be enabled live'); END;
          CREATE TABLE ledger_vendor_backoff(vendor TEXT PRIMARY KEY, failures INTEGER NOT NULL, retry_after TEXT NOT NULL);
          CREATE TABLE ledger_fixture_daily_rollup AS SELECT * FROM ledger_daily_rollup WHERE 0;
          CREATE TABLE ledger_fixture_reconciliation AS SELECT * FROM ledger_reconciliation WHERE 0;
          CREATE TABLE ledger_metrics(source_id TEXT NOT NULL REFERENCES ledger_sources(id), vendor TEXT NOT NULL, name TEXT NOT NULL, version TEXT NOT NULL,
            project TEXT NOT NULL, period_start TEXT NOT NULL, period_end TEXT NOT NULL,
            value INTEGER, status TEXT NOT NULL CHECK(status IN ('complete','partial','failed')),
            PRIMARY KEY(source_id,name,version,project,period_start,period_end));
          INSERT INTO ledger_migrations VALUES(2);
          PRAGMA user_version=2;`);
        if (db.pragma('foreign_key_check').length) throw new Error('Ledger migration foreign key check failed');
      }).immediate();
    } finally { db.pragma('foreign_keys = ON'); }
  }
  if (db.pragma('user_version', { simple: true }) === 2) {
    // Preserve row ids, raw evidence, allocations and all inbound foreign keys.
    // A transaction's gross and fee share its vendor id, distinguished by kind.
    db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        if (db.pragma('user_version', { simple: true }) >= 3) return;
        const definition = db.prepare("SELECT sql FROM sqlite_master WHERE name='ledger_entries'").get().sql;
        if (db.pragma('table_info(ledger_entries)').some(c => c.name === 'external_id')) {
          const sql = definition.replace('CREATE TABLE ledger_entries', 'CREATE TABLE ledger_entries_v3')
            .replace("kind IN ('charge','revenue','credit','refund','fee')", "kind IN ('charge','revenue','credit','refund','fee','dispute','reversal','transfer','payout','adjustment')")
            .replace('UNIQUE(source_id,external_id,basis)', 'UNIQUE(source_id,external_id,basis,kind)')
            .replace("OR (kind IN ('charge','revenue','fee') AND amount_minor>=0)", "OR (kind IN ('charge','revenue','fee') AND amount_minor>=0) OR kind IN ('dispute','reversal','transfer','payout','adjustment')");
          db.exec(sql);
          db.exec(`INSERT INTO ledger_entries_v3 SELECT * FROM ledger_entries;
            DROP TABLE ledger_entries; ALTER TABLE ledger_entries_v3 RENAME TO ledger_entries;
            CREATE INDEX ledger_entry_scope ON ledger_entries(vendor,vendor_account,currency,period_start,period_end,basis);
            CREATE INDEX ledger_entry_event ON ledger_entries(event_id);`);
        }
        db.exec(`ALTER TABLE ledger_sources ADD COLUMN source_mode TEXT NOT NULL DEFAULT 'live' CHECK(source_mode IN ('test','live'));
          ALTER TABLE ledger_sources ADD COLUMN metadata_opt_in INTEGER NOT NULL DEFAULT 0 CHECK(metadata_opt_in IN (0,1));
          INSERT INTO ledger_migrations VALUES(3); PRAGMA user_version=3;`);
        if (db.pragma('foreign_key_check').length) throw new Error('Ledger migration foreign key check failed');
      }).immediate();
    } finally { db.pragma('foreign_keys = ON'); }
  }
  if (db.pragma('user_version', { simple: true }) === 3) {
    db.transaction(() => {
      if (db.pragma('user_version', { simple: true }) >= 4) return;
      db.exec(`ALTER TABLE ledger_sources ADD COLUMN source_identity TEXT;
        ALTER TABLE ledger_sources ADD COLUMN canonical_source_id TEXT REFERENCES ledger_sources(id);
        ALTER TABLE ledger_entries ADD COLUMN bill_subscription_id TEXT;
        ALTER TABLE ledger_entries ADD COLUMN bill_period_start TEXT;
        ALTER TABLE ledger_entries ADD COLUMN bill_period_end TEXT;
        ALTER TABLE ledger_metrics RENAME TO ledger_metrics_v3;
        CREATE TABLE ledger_metrics(source_id TEXT NOT NULL REFERENCES ledger_sources(id),vendor TEXT NOT NULL,
          service TEXT NOT NULL,name TEXT NOT NULL,version TEXT NOT NULL,project TEXT NOT NULL,
          period_start TEXT NOT NULL,period_end TEXT NOT NULL,import_period TEXT NOT NULL,value INTEGER,
          status TEXT NOT NULL CHECK(status IN ('complete','partial','failed')),
          PRIMARY KEY(source_id,service,name,version,project,period_start,period_end));
        INSERT INTO ledger_metrics SELECT source_id,vendor,'',name,version,project,period_start,period_end,
          substr(period_start,1,7),value,'partial' FROM ledger_metrics_v3;
        `);
      const canonical = new Map();
      for (const row of db.prepare('SELECT * FROM ledger_sources ORDER BY last_success DESC,id').all()) {
        const identity = sourceIdentity(row);
        if (!identity) continue;
        const winner = canonical.get(identity);
        if (!winner) {
          canonical.set(identity,row.id);
          db.prepare('UPDATE ledger_sources SET source_identity=? WHERE id=?').run(identity,row.id);
          continue;
        }
        // Keep conflicting rows and all raw/foreign-key evidence in the archived
        // source. Move only unique history to the surviving import authority.
        db.prepare(`UPDATE ledger_entries AS old SET source_id=? WHERE source_id=? AND NOT EXISTS
          (SELECT 1 FROM ledger_entries current WHERE current.source_id=? AND current.external_id=old.external_id
            AND current.basis=old.basis AND current.kind=old.kind)`).run(winner,row.id,winner);
        db.prepare(`INSERT OR IGNORE INTO ledger_coverage SELECT ?,period,status,import_run_id FROM ledger_coverage WHERE source_id=?`).run(winner,row.id);
        db.prepare(`UPDATE ledger_sources SET canonical_source_id=?,enabled=0,billing_ok=0,
          lease_owner=NULL,lease_expiry=NULL WHERE id=?`).run(winner,row.id);
      }
      db.exec(`CREATE UNIQUE INDEX ledger_source_identity ON ledger_sources(source_identity) WHERE canonical_source_id IS NULL;
        CREATE UNIQUE INDEX ledger_source_account ON ledger_sources(vendor,vendor_account,source_mode,is_fixture,
          COALESCE(json_extract(credential_ref,'$.team_id'),''),COALESCE(json_extract(credential_ref,'$.org_id'),''),
          COALESCE(json_extract(credential_ref,'$.account_kind'),''))
          WHERE credential_ref IS NOT NULL AND canonical_source_id IS NULL;
        CREATE TRIGGER ledger_archived_source_enable BEFORE UPDATE ON ledger_sources
          WHEN NEW.canonical_source_id IS NOT NULL AND NEW.enabled=1
          BEGIN SELECT RAISE(ABORT,'Archived duplicate source cannot be enabled'); END;
        INSERT INTO ledger_migrations VALUES(4); PRAGMA user_version=4;`);
      // Old metrics have no service evidence. Retain them in the legacy table
      // but withdraw their allocations until a complete service-scoped import.
      db.exec(`CREATE TABLE ledger_allocation_evidence_v3 AS SELECT * FROM ledger_allocations
        WHERE basis_metric NOT IN ('vendor','assign','even','overhead') AND basis_metric IS NOT NULL;
        CREATE TABLE ledger_supersession_evidence_v3 AS SELECT id,superseded_by FROM ledger_entries
          WHERE amount_fidelity='expected' AND superseded_by IS NOT NULL;
        UPDATE ledger_subscription_occurrences SET superseded_by=NULL WHERE entry_id IN
          (SELECT id FROM ledger_entries WHERE amount_fidelity='expected');
        UPDATE ledger_entries SET superseded_by=NULL WHERE amount_fidelity='expected';
        UPDATE ledger_entries SET duplicate_of=NULL WHERE duplicate_of IN
          (SELECT e.id FROM ledger_entries e JOIN ledger_sources s ON s.id=e.source_id WHERE s.canonical_source_id IS NOT NULL);
        UPDATE ledger_entries SET unallocated_reason='Metric coverage requires a service-scoped refresh'
        WHERE id IN (SELECT entry_id FROM ledger_allocations WHERE basis_metric NOT IN ('vendor','assign','even','overhead') AND basis_metric IS NOT NULL);
        DELETE FROM ledger_allocations WHERE basis_metric NOT IN ('vendor','assign','even','overhead') AND basis_metric IS NOT NULL;`);
      if(publishMigration)publishMigration();
      if (db.pragma('foreign_key_check').length) throw new Error('Ledger migration foreign key check failed');
    }).immediate();
  }
  if (db.pragma('user_version', {simple:true}) === 4) {
    db.transaction(()=>{
      if(db.pragma('user_version',{simple:true})>=5)return;
      db.exec(`ALTER TABLE ledger_entries ADD COLUMN monetary_evidence TEXT
        CHECK(monetary_evidence IS NULL OR monetary_evidence IN ('invoice','provider_charge','manual_expense','prepaid_purchase','prepaid_use','covered_usage','usage_value'));
        INSERT INTO ledger_migrations VALUES(5); PRAGMA user_version=5;`);
      // Source rollups are unchanged: classification is a read projection.
    }).immediate();
  }
  if(db.pragma('user_version',{simple:true})===5) {
    db.transaction(()=>{
      if (db.pragma('user_version', { simple: true }) >= LEDGER_SCHEMA_VERSION) return;
      db.exec(`ALTER TABLE ledger_entries ADD COLUMN financial_evidence TEXT CHECK(financial_evidence IS NULL OR json_valid(financial_evidence));
        CREATE TABLE ledger_import_staging(source_id TEXT NOT NULL REFERENCES ledger_sources(id),run_id TEXT NOT NULL,
          identity TEXT NOT NULL,payload TEXT NOT NULL CHECK(json_valid(payload)),PRIMARY KEY(source_id,run_id,identity));
        CREATE TABLE ledger_import_cursors(source_id TEXT NOT NULL REFERENCES ledger_sources(id),run_id TEXT NOT NULL,
          cursor_hash TEXT NOT NULL,PRIMARY KEY(source_id,run_id,cursor_hash));
        CREATE TABLE ledger_marketing_connections(id TEXT PRIMARY KEY,resource TEXT NOT NULL,label TEXT NOT NULL,inventory TEXT);
        CREATE TABLE ledger_marketing_coverage(source_id TEXT NOT NULL REFERENCES ledger_sources(id),period TEXT NOT NULL,
          revision TEXT NOT NULL,coverage TEXT NOT NULL,PRIMARY KEY(source_id,period));
        INSERT INTO ledger_migrations VALUES(6); PRAGMA user_version=6;`);
    }).immediate();
    return true;
  }
  return false;
}
