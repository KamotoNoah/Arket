import {test} from 'node:test';
import assert from 'node:assert/strict';
import {backupPresentation,type BackupStatus} from './backup-status';
test('quiet backup presentation distinguishes actual work, backoff, completion and unknown scope',()=>{
 const view=(phase:BackupStatus['phase'],admitted=true)=>backupPresentation({phase,batch:0,destinations:[]},admitted);
 assert.equal(view('copying').label,'Syncing backups');assert.equal(view('pending').active,false);assert.equal(view('pending').visible,true);
 assert.equal(view('complete').visible,false);assert.equal(view('complete').complete,true);
 for(const phase of ['unknown','checking','idle','empty'] as const){assert.equal(view(phase).complete,false);assert.equal(view(phase).visible,false);}
 assert.equal(view('empty',false).label,'Backup status not established');assert.equal(view('empty',true).label,'No trade records to back up yet');
});
