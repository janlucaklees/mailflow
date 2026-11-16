import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { archiveIsAllMail } from './archiveStructure.js';

// Mirrors the server's resolveArchiveFolder order: mapping, \Archive, an archive-like name, \All.
describe('archiveIsAllMail', () => {
  const allMail = { path: '[Gmail]/All Mail', name: 'All Mail', special_use: '\\All' };
  test('Gmail without an archive folder archives into All Mail', () => {
    assert.equal(archiveIsAllMail({}, [{ path: 'INBOX', name: 'INBOX' }, allMail]), true);
  });
  test('a mapped All Mail is All Mail', () => {
    assert.equal(archiveIsAllMail({ archive: allMail.path }, [allMail, { path: 'Archive', name: 'Archive', special_use: '\\Archive' }]), true);
  });
  test('an \\Archive folder or an archive-like name comes before All Mail', () => {
    assert.equal(archiveIsAllMail({}, [allMail, { path: 'X', name: 'X', special_use: '\\Archive' }]), false);
    assert.equal(archiveIsAllMail({}, [allMail, { path: 'Old archives', name: 'Old archives' }]), false);
  });
  test('a mapping to an ordinary folder is not All Mail', () => {
    assert.equal(archiveIsAllMail({ archive: 'Projects' }, [allMail, { path: 'Projects', name: 'Projects' }]), false);
  });
  test('no folders, no All Mail', () => {
    assert.equal(archiveIsAllMail(undefined, undefined), false);
  });
});
