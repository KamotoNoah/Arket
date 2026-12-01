// Read-only background-work projection. A batch is at most four records;
// its complete copies do not certify the rest of an account's history.
export type BackupStatus={phase:"checking"|"copying"|"pending"|"complete"|"idle"|"empty"|"unknown";
 total?:number;pending?:number;batch:number;destinations:{url:string;copied:number;checkedAt?:number}[]};
export function backupPresentation(status:BackupStatus|undefined,admitted=true){
 const phase=status?.phase??"unknown";
 const label=phase==="copying"?"Syncing backups":phase==="pending"?"Backup sync pending":phase==="complete"?"Backups up to date":
  phase==="empty"&&admitted?"No trade records to back up yet":phase==="checking"?"Checking backup status":phase==="idle"?"No pending backup copies":"Backup status not established";
 return {label,active:phase==="copying",pending:phase==="pending",complete:phase==="complete",visible:phase==="copying"||phase==="pending"};
}
