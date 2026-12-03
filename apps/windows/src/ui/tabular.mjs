// Quote embedded separators and keep untrusted strings from becoming spreadsheet formulas.
function cell(value){
  let s=String(value??"");
  if(typeof value==="string"&&/^\s*[=+@-]/u.test(s))s="'"+s;
  return /["\t\r\n]/u.test(s)?'"'+s.replaceAll('"','""')+'"':s;
}
export function tabular(rows){
  return rows.map(row=>row.map(cell).join("\t")).join("\r\n");
}
