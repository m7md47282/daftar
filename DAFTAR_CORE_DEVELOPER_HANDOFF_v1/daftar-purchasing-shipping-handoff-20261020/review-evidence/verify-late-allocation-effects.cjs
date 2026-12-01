'use strict';
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),assert=require('node:assert/strict');
const site=path.resolve(__dirname,'../../daftar-workspace-20261017/site');
function scenario(received,sold){
 const memory=new Map();let serial=0;
 const vendor={id:'LATE-S',reference:'LATE-S',name:'مورد فحص توزيع معزول',legalName:'مورد فحص توزيع معزول',status:'active',supplierType:'local',currency:'SAR',branches:['R'],payablesAccountId:'chart:210101',advanceAccountId:'chart:110401',vatStatus:'unregistered',billing:{country:'SA'}};
 const w={addEventListener(){},dispatchEvent(){},DaftarVendorStore:{list:()=>[vendor]}},c={window:w,console,localStorage:{getItem:k=>memory.get(k)||null,setItem:(k,v)=>memory.set(k,v)}};
 vm.createContext(c);
 for(const file of ['accounts.js','vendor-policy.js','erp/cycle-engine.js','erp/sales-core.js','erp/sales-stock.js','erp/sales-finance.js','erp/sales-extra.js','erp/sales-billing.js','erp/cycle-settlement.js','erp-administration.js','erp-store.js'])vm.runInContext(fs.readFileSync(path.join(site,'dist',file),'utf8'),c,{filename:file});
 const E=w.DaftarERPStore;
 function go(type,p={}){const r=E.execute({id:'LATE-'+(++serial),type,date:'2026-10-20',actor:'owner',branch:'R',...p});assert(r.ok,r.errors.join());return r;}
 go('shipment',{shipment:'LATE-SH',supplier:vendor.id,owned:true});
 go('invoice',{shipment:'LATE-SH',supplier:vendor.id,invoice:'LATE-GOODS',reference:'LATE-GOODS',currency:'SAR',rate:1,taxRate:0,recoverable:false,lines:[{item:'A',qty:100,rolls:1,unit:'metre',price:10}]});
 go('allocate',{shipment:'LATE-SH',method:'financial'});
 go('receipt',{shipment:'LATE-SH',item:'A',warehouse:'R',lengths:[received]});
 go('saleInvoice',{invoice:'LATE-SALE',customer:'C1',currency:'SAR',rate:1,taxRate:0,mode:'direct',lines:[{item:'A',warehouse:'R',qty:sold,price:20}]});
 const before=E.read();
 go('cost',{shipment:'LATE-SH',supplier:vendor.id,invoice:'LATE-COST',reference:'LATE-COST',currency:'SAR',rate:1,taxRate:0,recoverable:false,eligible:true,amount:100,description:'فرق تكلفة100 للمصدر نفسه'});
 const r=go('allocate',{shipment:'LATE-SH',method:'financial'}),after=E.read(),journal=after.journals.at(-1);
 const signed=role=>Math.round(journal.lines.filter(l=>l.accountRole===role).reduce((n,l)=>n+l.signed,0)*100)/100;
 assert.equal(after.inventory.A.qty,before.inventory.A.qty);
 const expectedInv=received-sold,expectedCogs=sold,expectedClear=-(expectedInv+expectedCogs);
 assert.equal(signed('INV'),expectedInv);assert.equal(signed('COGS'),expectedCogs);assert.equal(signed('CLEAR'),expectedClear);
 return {shipmentMetres:100,receivedMetres:received,soldMetres:sold,remainingInInventory:received-sold,unreceivedMetres:100-received,costDelta:100,before:{qty:before.inventory.A.qty,value:before.inventory.A.value},after:{qty:after.inventory.A.qty,value:after.inventory.A.value},adjustment:{INV:signed('INV'),COGS:signed('COGS'),CLEAR:signed('CLEAR'),unreceivedNewCostRetainedInCLEAR:100-received},journal,passed:true};
}
const result={isolated_vm:true,not_customer_browser:true,scope:'two exact decimal examples of late allocation; not a solution of the separate average-precision defect',cases:[scenario(100,60),scenario(80,50)],passed:2,failed:0};
fs.writeFileSync(path.join(__dirname,'late-allocation-effects.json'),JSON.stringify(result,null,2)+'\n');
console.log(JSON.stringify(result,null,2));
