"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const {postcodeRule,fullPostcode,overlaps,validateZone,createDeliveryZones}=require("../delivery-zones");

class MemoryDb {
  constructor(){this.zones=[];this.rules=[];this.orders=[];this.next=1;}
  async connect(){let snapshot;return {query:async(sql,args=[])=>{
    const q=sql.replace(/\s+/g," ").trim();
    if(q==="BEGIN"){snapshot=structuredClone({zones:this.zones,rules:this.rules,next:this.next});return {rows:[]};}
    if(q==="ROLLBACK"){Object.assign(this,snapshot);return {rows:[]};}
    if(q==="COMMIT"||q.startsWith("LOCK TABLE"))return {rows:[]};
    return this.query(sql,args);
  },release(){}};}
  async query(sql,args=[]){
    const q=sql.replace(/\s+/g," ").trim();
    if(q.startsWith("SELECT id,name,fee,active"))return {rows:structuredClone(this.zones)};
    if(q.startsWith("SELECT zone_id,postcode,kind,outward"))return {rows:structuredClone(this.rules)};
    if(q.startsWith("SELECT DISTINCT z.id,z.name,z.fee FROM delivery_zones")){
      const ids=new Set(this.rules.filter(r=>r.postcode===args[0]||(r.kind==="outward"&&r.outward===args[1])).map(r=>r.zone_id));
      return {rows:this.zones.filter(z=>z.active&&ids.has(z.id)).map(({id,name,fee})=>({id,name,fee}))};
    }
    if(q.startsWith("SELECT COUNT(*)::int AS n FROM orders"))return {rows:[{n:this.orders.filter(o=>o.userId===args[0]&&o.status!=="awaiting_payment").length}]};
    if(q.startsWith("INSERT INTO delivery_zones")){const [name,fee,active]=args,id=this.next++;this.zones.push({id,name,fee,active});return {rows:[{id}]};}
    if(q.startsWith("UPDATE delivery_zones")){const [name,fee,active,id]=args;Object.assign(this.zones.find(z=>String(z.id)===String(id)),{name,fee,active});return {rows:[]};}
    if(q.startsWith("DELETE FROM delivery_zones")){this.zones=this.zones.filter(z=>String(z.id)!==String(args[0]));this.rules=this.rules.filter(r=>String(r.zone_id)!==String(args[0]));return {rows:[]};}
    if(q.startsWith("DELETE FROM delivery_zone_postcodes")){this.rules=this.rules.filter(r=>String(r.zone_id)!==String(args[0]));return {rows:[]};}
    if(q.startsWith("INSERT INTO delivery_zone_postcodes")){const [zone_id,postcode,kind,outward]=args;this.rules.push({zone_id,postcode,kind,outward});return {rows:[]};}
    throw Error("Unexpected test query: "+q);
  }
}
const zone=(name,fee,postcodes,active=true)=>({name,fee,postcodes,active});

test("UK postcode rules normalize and match complete codes and outward codes",()=>{
  assert.deepEqual(postcodeRule(" ec1a  1bb "),{postcode:"EC1A1BB",outward:"EC1A",kind:"full"});
  assert.equal(postcodeRule(" e1 ").kind,"outward");
  assert.equal(fullPostcode("GIR 0AA").outward,"GIR");
  for(const value of ["", "London", "E1", "E1 6A", "E1 6AN extra"])assert.equal(fullPostcode(value),null);
  assert.equal(overlaps(postcodeRule("E1"),postcodeRule("E1 6AN")),true);
  assert.equal(overlaps(postcodeRule("E1"),postcodeRule("E10 1AA")),false);
  assert.equal(overlaps(postcodeRule("E1 6AN"),postcodeRule("E1 7AA")),false);
});

test("zone validation rejects invalid fees and redundant coverage",()=>{
  assert.throws(()=>validateZone(zone("North",-1,"N1")));
  assert.throws(()=>validateZone(zone("North","1.001","N1")));
  assert.throws(()=>validateZone(zone("North",2,"N1, N1 1AA")));
  assert.throws(()=>validateZone(zone("North",2,"not a postcode")));
  assert.equal(validateZone(zone("North",0,"N1, n1")).rules.length,1);
});

test("zones can be created, edited, activated and deleted with overlap protection",async()=>{
  const db=new MemoryDb(),zones=createDeliveryZones(db);
  await zones.change(null,zone("East",5.99,"E1, E2 8AA"),"create");
  await zones.change(null,zone("Other",3,"E1 6AN",false),"create");
  await assert.rejects(zones.change(2,{active:true},"status"),/overlaps/);
  assert.equal((await zones.list()).length,2);
  await zones.change(1,zone("East",4,"E1, E2 8AA"),"update");
  assert.equal(Number((await zones.lookup("e1 6an")).zone.fee),4);
  assert.equal((await zones.lookup("E10 1AA")).zone,null);
  await zones.change(1,{active:false},"status");
  await zones.change(2,{active:true},"status");
  assert.equal((await zones.lookup("E1 6AN")).zone.name,"Other");
  await zones.change(2,{},"delete");
  assert.equal((await zones.lookup("E1 6AN")).zone,null);
});

test("coverage precedes promotions and first-order rules ignore unpaid checkouts",async()=>{
  const db=new MemoryDb(),zones=createDeliveryZones(db);
  await zones.change(null,zone("East",4.5,"E1"),"create");
  await zones.change(null,zone("West",8,"W1"),"create");
  db.orders.push({userId:1,status:"awaiting_payment"});
  assert.equal((await zones.calculate(1,100,"E1 6AN")).reason,"First order");
  db.orders.push({userId:1,status:"delivered"});
  assert.equal((await zones.calculate(1,100,"E1 6AN")).fee,4.5);
  assert.equal((await zones.calculate(1,100,"W1 1AA")).fee,8);
  assert.equal((await zones.calculate(1,100.01,"E1 6AN")).reason,"Order over £100");
  assert.equal((await zones.calculate(1,200,"N1 1AA")).available,false);
  assert.equal((await zones.calculate(1,200,"E1")).available,false);
  await zones.change(1,zone("East",6,"E1"),"update");
  assert.equal((await zones.calculate(1,20,"E1 6AN")).fee,6);
});
