'use strict';
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const site=path.resolve(__dirname,'../../daftar-workspace-20261017/site');
const memory=new Map();let serial=0;
const vendor={id:'REPRO-S',reference:'REPRO-S',name:'مورد إعادة إنتاج معزول',legalName:'مورد إعادة إنتاج معزول',status:'active',supplierType:'local',currency:'SAR',branches:['R'],payablesAccountId:'chart:210101',advanceAccountId:'chart:110401',vatStatus:'unregistered',billing:{country:'SA'}};
const w={addEventListener(){},dispatchEvent(){},DaftarVendorStore:{list:()=>[vendor]}};
const c={window:w,console,localStorage:{getItem:k=>memory.get(k)||null,setItem:(k,v)=>memory.set(k,v)}};
vm.createContext(c);
for(const file of ['accounts.js','vendor-policy.js','erp/cycle-engine.js','erp/sales-core.js','erp/sales-stock.js','erp/sales-finance.js','erp/sales-extra.js','erp/sales-billing.js','erp/cycle-settlement.js','erp-administration.js','erp-store.js'])vm.runInContext(fs.readFileSync(path.join(site,'dist',file),'utf8'),c,{filename:file});
const E=w.DaftarERPStore;
function execute(type,p={}){const out=E.execute({id:'REPRO-'+(++serial),type,date:'2026-10-20',actor:'owner',branch:'R',...p});if(!out.ok)throw Error(JSON.stringify(out.errors));return out;}
execute('directPurchase',{invoice:'REPRO-OPEN',reference:'REPRO-OPEN',supplier:vendor.id,currency:'SAR',rate:1,taxRate:0,recoverable:false,warehouse:'R',lines:[{item:'A',qty:100,rolls:1,lengths:[100],unit:'metre',price:14}]});
execute('shipment',{shipment:'REPRO-SH',supplier:vendor.id,owned:true});
// Isolate the receipt against the agreed allocation snapshot; this is not a test of commercial invoice conversion or the five-item allocator.
const seeded=E.read(),sh=seeded.shipments['REPRO-SH'];
sh.lines.A={qty:182.88,rolls:4,bought:2600,received:0,returned:0,writtenOff:0};
sh.allocated.A=3109.96;sh.allocationApproved=true;
memory.set(E.storageKey,JSON.stringify(seeded));
const before=E.read(),out=execute('receipt',{shipment:'REPRO-SH',item:'A',warehouse:'R',lengths:[45,46.44]});
const actual=out.state.inventory.A;
const result={fixture:'isolated canonical receipt from a seeded approved allocation snapshot',not_customer_browser:true,not_full_five_item_source_execution:true,source:{shipment_metres:182.88,allocated_cost:3109.96,receipt_metres:91.44,receipt_yards_equivalent:100,lengths:[45,46.44]},before:{qty:before.inventory.A.qty,value:before.inventory.A.value,average:before.inventory.A.average},expected:{qty:191.44,value:2954.98,average:2954.98/191.44,sourceCost:1554.98},actual:{qty:actual.qty,value:actual.value,average:actual.average,sourceCost:out.result.sourceCost},difference:{value:Math.round((actual.value-2954.98)*100)/100},journal:out.state.journals.at(-1),finding:'cycle-engine reconcileStock rounds average to two decimals and regenerates inventory value from that rounded average'};
fs.writeFileSync(path.join(__dirname,'receipt-average-reproduction.json'),JSON.stringify(result,null,2)+'\n');
console.log(JSON.stringify(result,null,2));
if(result.actual.value===result.expected.value)process.exitCode=2;
