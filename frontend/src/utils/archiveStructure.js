// Whether this account's archive resolves to Gmail's All Mail, in the order the server's
// resolveArchiveFolder picks: the mapping, a \Archive folder, a name containing "archive", then
// \All. Archiving there drops a label instead of moving mail, so there are no subfolders to file
// into and the archive structure setting does not apply.
export function archiveIsAllMail(folderMappings, folders) {
  const list = folders || [];
  const path = folderMappings?.archive
    || (list.find(f => f.special_use === '\\Archive')
      || list.find(f => (f.name || '').toLowerCase().includes('archive'))
      || list.find(f => f.special_use === '\\All'))?.path;
  return Boolean(path) && list.find(f => f.path === path)?.special_use === '\\All';
}
