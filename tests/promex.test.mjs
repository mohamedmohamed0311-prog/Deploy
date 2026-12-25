import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {randomUUID} from 'node:crypto';
import {applyChanges,project,storefront} from '../supabase/functions/service-state/access.mjs';

const put = (...put) => ({put,remove:[]});
const remove = (...remove) => ({remove,put:[]});
function setup() {
    const directory=['executive','hr','hr','technician','customer'].map((role,i)=>({
        id:'id'+i,username:'user'+i,name:'Name'+i,role,access:'ac',membership:['ac'],contactPhone:'0102222222'+i
    }));
    const ac={name:'ac',ca_tasks:[],ca_orders:[],ca_customer_folders:[],ca_cs_chats:[],
        ca_live_locations:[],ca_import_ledger:[],ca_custom_jobs:[],ca_revenue_reset_baseline:1200};
    const store={directory,ac,other:{...ac,name:'other'},site:{ca_products:[],ca_services:[]},other_site:{}};
    const actors=directory.map(user=>({user,section:user.role==='customer'?null:'ac'}));
    const save=(i,changes)=>applyChanges(store,actors[i],structuredClone(changes));
    const view=i=>structuredClone(project(store,actors[i]));
    return {store,ac,actors,view,save};
}
function row(id,source='arabi') {
    return {id,source,appliance:'ac',orderType:'Tech Fix Service',phase:'repair',orderId:'',status:'Open',
        customerName:'Test',title:'Repair',uploadName:'same.xlsx',uploadId:randomUUID(),uploadedById:'fake'};
}

test('CS receives Cairo daily totals only and cannot approve payments or overwrite private fields',()=>{
    const {ac,view,save}=setup();
    ac.ca_orders=[
        {id:'sale',date:'2026-12-01',paymentStatus:'approved',amount:50,transactionRef:'hidden',gateway:'hidden'},
        {id:'paid',date:'2026-12-01',type:'Insurance',amount:100,status:'Approved',insuranceMonth:'2026-12'},
        {id:'unpaid',date:'2026-12-01',type:'Warranty',amount:100,status:'Pending'}
    ];
    ac.ca_tasks=[{...row('job'),status:'Done',paymentStatus:'approved',amountReceived:75,paymentRef:'hidden',
        paymentDecidedAt:'2026-12-01T23:30:00Z',paymentMethod:'hidden'},
        {...row('pending'),status:'Done',paymentStatus:'pending',amountReceived:500}];
    ac.ca_customer_folders=[{id:'f',name:'Test',insurance:{startMonth:'2026-11',amount:100,payments:{
        '2026-11':{paid:true,paidAt:'2026-12-01',by:'user0',ref:'hidden'},
        '2026-12':{paid:true,paidAt:'2026-12-01',via:'customer',by:'user0',amount:100}
    }}}];
    const data=view(1).data;
    assert.deepEqual(data.ca_daily_collections,{'2026-12-01':250,'2026-12-02':75});
    assert.doesNotMatch(JSON.stringify(data),/hidden|amountReceived|paymentStatus|gateway|revenue_reset|insuranceMonth|payments|unpaid/);
    assert.equal(data.ca_orders.length,1);
    for(const changes of [
        {ca_orders:put({...data.ca_orders[0],paymentStatus:'rejected'})},
        {ca_tasks:put({...data.ca_tasks[1],paymentStatus:'approved'})},
        {ca_customer_folders:put({...data.ca_customer_folders[0],warranty:{}})},
        {ca_orders:remove('paid')},{ca_tasks:remove('job')},{ca_revenue_reset_baseline:{value:1}}
    ]) assert.throws(()=>save(1,changes),/denied/);
    save(1,{ca_orders:put({...data.ca_orders[0],areaCode:'31'}),ca_tasks:put({...data.ca_tasks[0],repairSerials:{model:{value:'001'}}})});
    assert.equal(ac.ca_orders[0].amount,50);
    assert.equal(ac.ca_tasks[0].paymentRef,'hidden');
    assert.equal(view(0).data.ca_tasks[0].repairSerials.model.value,'001');
});

test('old plans, titles, monthly records and policy overrides survive the Warranty rename',()=>{
    const {store,ac,view,save}=setup();
    store.site.ca_policies={en:{title:'Cooling Art Protection Insurance'},ar:{terms:['تأمين كولينج آرت']}};
    assert.deepEqual(storefront(store).ca_policies,{en:{title:'PROMEX Warranty'},ar:{terms:['ضمان PROMEX']}});
    ac.ca_orders.push({id:'old',username:'user4',type:'Insurance',itemTitle:'Protection Insurance (ref 1)',status:'Approved',insuranceMonth:'2026-12'});
    ac.ca_customer_folders.push({id:'f',phone:'01022222224',insurance:{startMonth:'2026-12',payments:{'2026-12':{paid:true}}}});
    for (const i of [0,4]) {
        const data=view(i).data;
        assert.equal(data.ca_orders[0].type,'Warranty');
        assert.equal(data.ca_orders[0].itemTitle,'Warranty (ref 1)');
        assert.equal(data.ca_orders[0].warrantyMonth,'2026-12');
        assert.ok(data.ca_customer_folders[0].warranty.payments['2026-12'].paid);
    }
    save(4,{ca_orders:put({id:'new',username:'user4',type:'Warranty',status:'Approved'})});
    assert.equal(ac.ca_orders[0].status,'Pending');
});

for (const source of ['sheet','arabi']) test(source+' ownership survives reassignment, handoff and forged deletion attempts',()=>{
    const {ac,view,save}=setup();
    ac.ca_tasks=[{...row('legacy',source),uploadedById:undefined}];
    for(const [i,id] of [[0,'admin'],[1,'mine'],[2,'theirs']]) save(i,{ca_tasks:put(row(id,source))});
    const find=id=>view(1).data.ca_tasks.find(t=>t.id===id);
    assert.equal(find('mine').uploadedById,'id1');
    for(const id of ['admin','theirs','legacy']) {
        const old=find(id);
        assert.throws(()=>save(1,{ca_tasks:remove(id)}),/denied/);
        assert.throws(()=>save(1,{ca_tasks:put({...old,uploadedById:'id1'})}),/denied/);
        assert.throws(()=>save(1,{ca_tasks:put({...old,uploadId:find('mine').uploadId})}),/denied/);
        assert.throws(()=>save(1,{ca_import_ledger:put({id:'removed-arabi:'+id})}),/denied/);
        save(1,{ca_tasks:put({...old,assignedTo:'user3',title:'changed'})});
        assert.equal(find(id).title,'Repair');
    }
    save(1,{ca_tasks:put({...find('mine'),assignedTo:'user3'})});
    save(3,{ca_tasks:put({...row('child',source),parentTaskId:'mine'})});
    assert.equal(find('child').uploadedById,'id1');
    assert.equal(find('child').uploadId,find('mine').uploadId);
    assert.throws(()=>save(1,{ca_tasks:remove('child')}));
    assert.throws(()=>save(1,{ca_tasks:remove('mine')}));
    assert.throws(()=>save(2,{ca_tasks:remove('mine','child')}));
    save(1,{ca_tasks:remove('mine','child')});
    save(0,{ca_tasks:remove('theirs','legacy')});
    assert.deepEqual(ac.ca_tasks.map(t=>t.id),['admin']);
});

const source=readFileSync(new URL('../js/script.js',import.meta.url),'utf8');
function browser(snapshot) {
    const e={classList:{add(){},remove(){},toggle(){},contains(){return false}},getAttribute(){},style:{},querySelectorAll(){return []},addEventListener(){},dataset:{}};
    const storage={getItem(){return null},setItem(){},removeItem(){}};
    const ctx={console,sessionStorage:storage,localStorage:storage,document:{...e,documentElement:e,body:e,
        readyState:'loading',getElementById:()=>null,querySelector(){return null}},
        matchMedia:()=>({matches:true,addEventListener(){}}),addEventListener(){},setInterval(){},setTimeout(){},clearTimeout(){},
        MutationObserver:class{observe(){}},navigator:{},location:{hash:''},snapshot,TextEncoder,crypto:{randomUUID},confirm:()=>true};
    ctx.window=ctx;
    return runInNewContext(source+'\n'+[
        'acceptSnapshot(snapshot); showToast=renderAdminDashboard=renderArabiPage=startLocationSharing=()=>{};',
        'getCurrentViewId=()=>"arabi"; window.XLSX={}; readSheetMatrix=async file=>file.rows; parseArabiRows=rows=>rows;',
        '({state,document,applyRoleBasedNav,refreshQuickNav,getTaskCounts,getTasksForCounter,reassignTask,setArabiDisposition,buildTaskRow,canAcceptPayments,',
        'importCustomerRows,handleArabiFile,makeArabiOrder,deleteSheet,deleteArabiRow,sheetUploads,clearArabiRows,plateField,customerDetails,insDetailHtml,',
        'changes:()=>JSON.parse(JSON.stringify(changesSince(cloud.base,cloud.values)))})'
    ].join('\n'),ctx);
}
test('mobile shortcuts use desktop navigation permissions and technician dashboard aliases',()=>{
    const {view}=setup();
    for(const [id,expected] of [[0,['home','dashboard','chats']],[1,['home','dashboard','chats']],
        [3,['home','dashboard']],[4,['home','products','tech-fix']]]) {
        const app=browser(view(id));
        let clicked;
        const links={};
        function element(key) {
            let hidden=false;
            return {classList:{toggle(name,value){hidden=value},add(){hidden=true},remove(){hidden=false},contains(){return hidden}},
                setAttribute(name,value){this[name]=value},removeAttribute(name){delete this[name]},
                click(){clicked=key},querySelector:()=>({})};
        }
        const buttons=['home','dashboard','chats','products','tech-fix'].map(view=>({
            ...element(view),dataset:{view,en:view,ar:view}
        }));
        const dock=links.quickNav={...element('dock'),hidden:true,querySelectorAll:()=>buttons};
        app.document.getElementById=key=>links[key] ||= element(key);
        app.document.querySelector=key=>element(key);
        app.applyRoleBasedNav();
        app.refreshQuickNav(id===3?'tech-dashboard':'home');
        assert.equal(dock.hidden,false);
        assert.deepEqual(buttons.filter(b=>!b.hidden).map(b=>b.dataset.view),expected);
        assert.equal(buttons.find(b=>b['aria-current']==='page').dataset.view,id===3?'dashboard':'home');
        for(const b of buttons) {
            if(b.hidden) {assert.equal(b.onclick,null);continue;}
            b.onclick();
            assert.equal(clicked,b.dataset.view==='dashboard'?'#authNavBox button':'nav-'+b.dataset.view);
        }
    }
});
test('Arabi dispositions isolate waiting, late, workshop and delayed jobs, return clears both assignees',()=>{
    const {ac,view,save}=setup();
    ac.ca_tasks=[{...row('t'),phase:'workshop',assignedTo:'user3',assistantTo:'old',delay:{until:'2026-01-01'},
        assignedAt:'2026-01-01',acceptedBy:'user3',status:'In Progress'}];
    for (const key of ['arabiWithdrawn','arabiRequested']) {
        const app=browser(view(1));
        assert.equal(app.canAcceptPayments(),false);
        app.setArabiDisposition('t',key);
        for(const [k,v] of Object.entries(app.getTaskCounts())) assert.equal(v,k===key?1:0,k);
        const task=app.state.tasks[0];
        assert.match(app.buildTaskRow(task,[],true),/Return to Unassigned/);
        app.reassignTask('t','user3','technician');
        assert.equal(task.assignedTo,'');
        assert.equal(task.assistantTo,'');
        save(1,app.changes());
        const reloaded=browser(view(1));
        reloaded.setArabiDisposition('t','');
        save(1,reloaded.changes());
        const counts=browser(view(1)).getTaskCounts();
        assert.equal(counts.unassigned,1);
        assert.equal(counts.open,1);
        assert.equal(counts.late,0);
        assert.equal(counts[key],0);
    }
});

test('two CS imports into one folder only delete the owner’s history and preserve shared jobs',()=>{
    const {view,save,ac}=setup();
    for(const i of [1,2]) {
        const app=browser(view(i));
        assert.equal(app.importCustomerRows([{name:'Sample',phone:'01011111111',address:'A',issue:'issue '+i,orderId:'row-'+i}],'list.xlsx').added,1);
        save(i,app.changes());
    }
    const app=browser(view(1));
    const mine=app.state.tasks.find(t=>t.uploadedById==='id1');
    const theirs=app.state.tasks.find(t=>t.uploadedById==='id2');
    app.deleteSheet('sheet',theirs.uploadId);
    assert.equal(app.state.tasks.length,2);
    assert.doesNotMatch(app.sheetUploads('sheet'),new RegExp(theirs.uploadId));
    app.deleteSheet('sheet',mine.uploadId);
    save(1,app.changes());
    assert.deepEqual(ac.ca_tasks.map(t=>t.id),[theirs.id]);
    assert.equal(ac.ca_customer_folders[0].history.length,1);
    assert.equal(ac.ca_customer_folders[0].history[0].taskId,theirs.id);
    assert.equal(ac.ca_import_ledger.length,1);
});
test('Arabi batches with the same filename stay separate across admin and CS imports and returns',async()=>{
    const {view,save,ac}=setup();
    for(const i of [0,1,2]) {
        const app=browser(view(i));
        const rows=[{name:'Sample',address:'Street',phone:'01011111111',orderId:'order-'+i,fix:'Fix '+i,assigned:'user3'}];
        await app.handleArabiFile({files:[{name:'list.xlsx',rows}]});
        save(i,app.changes());
    }
    assert.equal(ac.ca_tasks.length,3);
    const app=browser(view(1));
    const mine=app.state.tasks.find(t=>t.uploadedById==='id1');
    app.clearArabiRows();
    for (const task of app.state.tasks.filter(t=>t.id!==mine.id)) {
        app.deleteArabiRow(task.id);
        app.deleteSheet('arabi',task.uploadId);
    }
    assert.equal(app.state.tasks.length,3);
    assert.equal(app.makeArabiOrder(mine).assignedTech,'user3');
    app.setArabiDisposition(mine.id,'arabiRequested');
    app.setArabiDisposition(mine.id,'');
    save(1,app.changes());
    const refreshed=browser(view(1));
    assert.equal(refreshed.makeArabiOrder(refreshed.state.tasks.find(t=>t.id===mine.id)).assignedTech,'');
    refreshed.deleteSheet('arabi',mine.uploadId);
    save(1,refreshed.changes());
    assert.deepEqual(ac.ca_tasks.map(t=>t.uploadedById),['id2','id0']);
    assert.ok(ac.ca_import_ledger.some(r=>r.id==='removed-arabi:'+mine.id));
    assert.equal(ac.ca_customer_folders[0].history.length,2);
    const admin=browser(view(0));
    admin.clearArabiRows();
    save(0,admin.changes());
    assert.equal(ac.ca_tasks.length,0);
});
test('Warranty combines historical imports, handoffs, reports and linked account events without crossing customers or CS finance limits',()=>{
    const {view,ac}=setup();
    ac.ca_customer_folders=[{id:'f',name:'Test',accountId:'id4',history:[
        {issue:'Legacy issue',notes:'<old note>',at:'2025-03-02',taskId:'removed'},
        {issue:'Service issue',taskId:'root',at:'2026-01-01'}],
        warranty:{startMonth:'2026-01',payments:{'2026-01':{paid:true,amount:250,ref:'payment-private',paidAt:'2026-01-02'}}}}];
    ac.ca_tasks=[{...row('root'),assignedTo:'user3',acceptedAt:'2026-01-02',status:'Done',completedAt:'2026-01-03'},
        {...row('child'),parentTaskId:'root',status:'Done',completedAt:'2026-01-04',techNotes:{text:'Service notes'},
            repairPhotos:{fanSerial:'https://example.org/photo.jpg'},repairSerials:{fanSerial:{value:'004-Z'}},amountReceived:990},
        {...row('external'),title:'Unrelated customer',folderId:'other'}];
    ac.ca_orders=[{id:'ord',username:'user4',type:'Product',itemTitle:'Unit order',date:'2026-01-05',
        customerFeedback:{rating:5,message:'Excellent',submittedAt:'2026-01-06'}},
        {id:'other',username:'unrelated',itemTitle:'Unrelated customer'}];
    ac.ca_cs_chats=[{id:'chat',customerUserId:'id4',topic:'Visit time',messages:[{text:'Visit tomorrow'}]},
        {id:'other-chat',customerUserId:'other',topic:'Unrelated customer'}];
    for(const id of [0,1]) {
        const snap=view(id);
        const html=browser(snap).insDetailHtml(snap.data.ca_customer_folders[0]);
        for (const text of ['Customer history','Legacy issue','&lt;old note&gt;','Service issue','Name3','Service notes',
            '004-Z','Unit order','Excellent','Visit tomorrow']) assert.ok(html.includes(text),text);
        assert.ok(html.indexOf('Excellent')<html.indexOf('Legacy issue'));
        assert.doesNotMatch(html,/Unrelated customer|<old note>/);
        if (id===0) assert.match(html,/payment-private/);
        else assert.doesNotMatch(html,/payment-private|990 EGP|Payment calendar/);
    }
});

test('photo editor keeps separate strings and untrusted text stays escaped',()=>{
    const app=browser(setup().view(1));
    const task={id:'test',status:'Done',repairPhotos:{fanSerial:'a',fanModel:'b'},repairSerials:{fanSerial:{value:'000<&"A'}}};
    assert.match(app.plateField(task,'fanSerial'),/000&lt;&amp;&quot;A/);
    assert.doesNotMatch(app.plateField(task,'fanModel'),/000/);
    assert.match(app.customerDetails({name:'<test>',phone:'01011110000',address:'Somewhere'}),/&lt;test&gt;/);
    assert.doesNotMatch(source,/Tesseract|scanPlate|BarcodeDetector|recognizePlate|navigateTo\('contact'\)/);
});
