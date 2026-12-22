export function buildVaultSafetyChecks({ recoveryStatus, autobackupStatus, backups }) {
  const phraseLoaded = recoveryStatus?.passphraseSet === true;
  const schedule = autobackupStatus?.schedule || 'off';
  const scheduleOn = schedule !== 'off';
  // Newest backup of any kind (the list is newest first). A fresh manual
  // backup made with the phrase loaded clears this check, so Re-run works.
  const latest = Array.isArray(backups) ? backups[0] || null : null;

  return [
    {
      id: 'recovery_phrase_set',
      pass: phraseLoaded,
      status: phraseLoaded
        ? 'Recovery phrase is loaded in this session.'
        : 'Set a recovery phrase before relying on restorable backups.',
      action: phraseLoaded ? 'Change' : 'Set phrase',
    },
    {
      id: 'phrase_loaded_this_session',
      pass: phraseLoaded,
      status: phraseLoaded
        ? 'Recovery phrase is loaded for this Orbit session.'
        : 'Recovery phrase is not loaded in this Orbit session.',
      action: phraseLoaded ? null : 'Load phrase',
    },
    {
      id: 'automatic_backups_on',
      pass: scheduleOn,
      status: scheduleOn ? `Automatic backups are ${schedule}.` : 'Automatic backups are off.',
      action: scheduleOn ? schedule : 'Turn on',
    },
    {
      id: 'crash_recovery_enabled',
      pass: true,
      status: 'Crash recovery is enabled.',
      action: null,
    },
    {
      id: 'last_backup_encrypted',
      pass: latest?.phraseLoadedAtBackup === true,
      status: latest
        ? (latest.phraseLoadedAtBackup === true
          ? 'Most recent backup was made with the recovery phrase loaded.'
          : 'Most recent backup was made without the recovery phrase loaded.')
        : 'No backups found.',
      action: latest?.phraseLoadedAtBackup === true ? null : 'Re-run',
    },
  ];
}
