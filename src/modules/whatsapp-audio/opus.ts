// Validación acotada de Ogg Opus mono (RFC 7845, RFC 6716).
// No decodifica audio: verifica estructura, duración anunciada y duración
// máxima computada por los paquetes, antes de entregarlo a un proveedor.
const invalid=()=>new Error("Audio Ogg Opus inválido");
export function opusDurationSeconds(bytes:Buffer,maxSeconds:number):number{
 let cursor=0,sequence=0,serial:number|undefined,continuing=false,ended=false;
 let packets=0,parts:Buffer[]=[],packetSize=0,samples=0,lastGranule=0n,preSkip=0;
 const maxSamples=maxSeconds*48000;
 while(cursor<bytes.length){
  if(ended||cursor+27>bytes.length||bytes.toString("ascii",cursor,cursor+4)!=="OggS"||bytes[cursor+4]!==0)throw invalid();
  const flags=bytes[cursor+5],granule=bytes.readBigInt64LE(cursor+6),currentSerial=bytes.readUInt32LE(cursor+14),seq=bytes.readUInt32LE(cursor+18);
  const count=bytes[cursor+26],headerEnd=cursor+27+count;
  if(flags&~7||headerEnd>bytes.length||seq!==sequence++||!!(flags&1)!==continuing||
    (cursor===0?!(flags&2):!!(flags&2))||(serial!==undefined&&serial!==currentSerial))throw invalid();
  serial=currentSerial; let body=headerEnd;
  for(let i=cursor+27;i<headerEnd;i++){
   const size=bytes[i]; if(body+size>bytes.length)throw invalid();
   packetSize+=size;
   if(packetSize>65536)throw invalid();
   parts.push(bytes.subarray(body,body+size)); body+=size; continuing=size===255;
   if(continuing)continue;
   const p=Buffer.concat(parts,packetSize);parts=[];packetSize=0;
   if(packets===0){
    if(p.length!==19||p.toString("ascii",0,8)!=="OpusHead"||p[8]!==1||p[9]!==1||p[18]!==0)throw invalid();
    preSkip=p.readUInt16LE(10);
   }else if(packets===1){
    if(p.length<16||p.toString("ascii",0,8)!=="OpusTags")throw invalid();
    const vendorLength=p.readUInt32LE(8);
    if(vendorLength>p.length-16)throw invalid();
   }else{
    if(!p.length||p.length>1275*48+64)throw invalid();
    const config=p[0]>>3,code=p[0]&3;
    const frame=config<12?[480,960,1920,2880][config%4]:config<16?[480,960][config%2]:[120,240,480,960][config%4];
    const frames=code===0?1:code===1||code===2?2:p.length>1?p[1]&63:0;
    if(!frames||frame*frames>5760)throw invalid();
    samples+=frame*frames;
    // Encoder pre-roll/trim puede sumar unos pocos milisegundos.
    if(samples>maxSamples+5760+preSkip)throw invalid();
   }
   packets++;
  }
  if(granule!==-1n){
   if(granule<lastGranule||granule>BigInt(samples))throw invalid();
   lastGranule=granule;
  }
  if(flags&4){if(continuing||granule<0n)throw invalid();ended=true;}
  cursor=body;
 }
 if(!ended||packets<3||lastGranule<=BigInt(preSkip)||lastGranule-BigInt(preSkip)>BigInt(maxSamples))throw invalid();
 return Number(lastGranule-BigInt(preSkip))/48000;
}
