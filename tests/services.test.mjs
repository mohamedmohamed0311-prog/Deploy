import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {actorFor, applyChanges, editableAccount, emailFor, moderateReview, moveWorker, project, registerCustomer, reviewFeed, sectionOf, serviceKeys, storefront} from '../supabase/functions/service-state/access.mjs';

const users = [
    ['admin','head-admin'], ['مدير تجريبي','executive'], ['مشرف تجريبي','executive'],
    ['ac-tech','technician','technician'], ['ot-tech','technician','technician'],
    ['ac-helper','technician','assistant'], ['ot-helper','technician','assistant'],
    ['client','customer'], ['second','customer'], ['manager','technician','technical-manager']
].map(([username,role,position],i) => ({id:'ID'+i,username,role,position,name:username,
    serviceSection:username.startsWith('ot-') ? 'other' : undefined}));
const ids = Object.fromEntries(users.map(u => [emailFor(u.username),'uid'+u.id]));
const auth = i => ({id:ids[emailFor(users[i].username)],email:emailFor(users[i].username)});
const account = (store,i,section) => actorFor(store.directory,auth(i),section);
const delta = (...put) => ({put,remove:[]});
function fixture() {
    const raw = {
        ca_users:users,ca_revenue_reset_baseline:10,
        ca_products:[{id:'AC-catalog'}],
        ca_tasks:[
            {id:'t1',folderId:'folder',appliance:'ac',assignedTo:'ac-tech',assistantTo:'ac-helper',status:'Open',areaCode:'A'},
            {id:'t2',folderId:'folder',productType:'غسالة',assignedTo:'ot-tech',assistantTo:'ot-helper',status:'Open',areaCode:'A'},
            {id:'t3',parentTaskId:'t2',status:'Done',source:'sheet',assignedTo:'ot-tech',orderType:'Tech Fix Service',paymentStatus:'approved',amountReceived:55}
        ],
        ca_orders:[{id:'o1',username:'client',appliance:'ac',paymentStatus:'approved',amount:100},
            {id:'o2',username:'client',appliance:'fridge',paymentStatus:'approved',amount:20},
            {id:'o3',username:'second',appliance:'ac'}],
        ca_cs_chats:[{id:'c1',topic:'AC-only'},{id:'c2',serviceSection:'other'}],
        ca_live_locations:[{id:'ac-tech'},{id:'ot-tech'}],
        ca_customer_folders:[{id:'folder',history:[{taskId:'t1',issue:'AC-only'},{taskId:'t2',issue:'washer'}],insurance:{amount:100}}]
    };
    // Mock the database rows produced by the cutover for a mixed test dataset.
    raw.ca_tasks[2].appliance = 'washer';
    const store = {site:{ca_products:raw.ca_products},directory:users.map((u,i)=>({...u,authId:auth(i).id,
        access:i < 2 ? 'both' : [2,4,6].includes(i) ? 'other' : 'ac',
        membership:i===7 ? ['ac','other'] : ['ac']}))};
    store.other_site={ca_products:[],ca_services:[],ca_about_videos:[]};
    for(const name of ['ac','other']) {
        const ac=name==='ac';
        store[name]={
            name,ca_tasks:raw.ca_tasks.filter(t=>sectionOf(t)===name),
            ca_orders:raw.ca_orders.filter(o=>sectionOf(o)===name),
            ca_cs_chats:[raw.ca_cs_chats[ac?0:1]],ca_live_locations:[raw.ca_live_locations[ac?0:1]],
            ca_revenue_reset_baseline:ac?10:0,ca_import_ledger:[],ca_custom_jobs:[],
            ca_customer_folders:[{id:'folder',history:[raw.ca_customer_folders[0].history[ac?0:1]],
                ...(ac ? {insurance:{amount:100}} : {})}]
        };
    }
    return store;
}
test('verified identities only, dual admins switch, restricted executive cannot request the other partition',()=>{
    const store=fixture();
    for(const id of [0,1]) for(const section of ['ac','other']) {
        const view=project(store,account(store,id,section));
        assert.equal(view.canSwitch,true);
        assert.equal(view.section,section);
        assert.equal(view.data.ca_tasks[0].id,section==='ac'?'t1':'t2');
    }
    const actor=account(store,2);
    assert.equal(actor.section,'other');
    assert.throws(()=>account(store,2,'ac'),/denied/);
    assert.throws(()=>actorFor(store.directory,{...auth(2),email:auth(0).email},'ac'),/denied/);
    const view=project(store,actor);
    assert.equal(view.canSwitch,false);
    assert.doesNotMatch(JSON.stringify(view),/ac-tech|ac-helper|AC-only|AC-catalog|second|authId|membership/);
    assert.deepEqual(view.data.ca_customer_folders[0].history,[{taskId:'t2',issue:'washer'}]);
    assert.equal(view.data.ca_customer_folders[0].insurance,undefined);
    assert.deepEqual(view.data.ca_live_locations,[{id:'ot-tech'}]);
    assert.equal(view.data.ca_orders.length,1);
});
test('access cannot be obtained through metadata, profile edits, account transfers or password resets',()=>{
    const store=fixture(), actor=account(store,2);
    for (const i of [0,1,2,3,5]) {
        assert.equal(Boolean(editableAccount(actor,store.directory[i])),false);
        assert.throws(()=>applyChanges(store,actor,{ca_users:delta({...users[i],role:'executive'})}));
    }
    assert.throws(()=>moveWorker(store,actor,'ID4'));
    assert.throws(()=>applyChanges(store,actor,{ca_products:delta({id:'new'})}));
    const identity={id:'uid123',email:'new@acsite.local',user_metadata:{username:'new',name:'مدير تجريبي',role:'head-admin',access:'both'}};
    registerCustomer(store.directory,identity);
    assert.equal(actorFor(store.directory,identity).user.role,'customer');
    assert.throws(()=>actorFor(store.directory,identity,'ac'));
});
test('assignments require a matching section, role, order and parent',()=>{
    for(const i of [0,1,2]) {
        const store=fixture(), actor=account(store,i,'other');
        const task=store.other.ca_tasks[0];
        for (const invalid of [{assignedTo:'ac-tech'},{assistantTo:'ac-helper'},{assignedTo:'ot-helper'},
            {assignedTo:'manager'},{assistantTo:'ot-tech'},{orderId:'o1'},{parentTaskId:'t1'},{appliance:'ac'}]) {
            assert.throws(()=>applyChanges(store,actor,{ca_tasks:delta({...task,...invalid})}),/denied/);
        }
        applyChanges(store,actor,{ca_tasks:delta({...task,assignedTo:'ot-tech',assistantTo:'ot-helper'})});
        assert.throws(()=>applyChanges(store,actor,{ca_tasks:{put:[],remove:['t1']}}));
    }
});
test('transfer releases open assignments, preserves closed history and changes worker access',()=>{
    const store=fixture();
    moveWorker(store,account(store,0,'other'),'ID4');
    assert.equal(store.other.ca_tasks[0].assignedTo,'');
    assert.equal(store.other.ca_tasks[1].assignedTo,'ot-tech');
    assert.throws(()=>account(store,4,'other'));
    assert.equal(account(store,4).section,'ac');
    assert.deepEqual(store.other.ca_live_locations,[]);
});
test('section reset cannot erase another team’s money or work',()=>{
    const store=fixture(), actor=account(store,2), ac=structuredClone(store.ac);
    applyChanges(store,actor,{ca_revenue_reset_baseline:{value:75}, ca_tasks:{put:[],remove:['t2','t3']}});
    assert.deepEqual(store.ac,ac);
    assert.deepEqual(store.other.ca_tasks,[]);
    assert.equal(store.other.ca_revenue_reset_baseline,75);
});
test('customer checkout routes to one team, customer only sees their own records',()=>{
    const store=fixture(), actor=account(store,7);
    store.ac.ca_areas=[{name:'A'}];
    store.other.ca_areas=[{name:'B'}];
    assert.equal(project(store,actor).data.ca_booking_areas[0].name,'B');
    assert.throws(()=>applyChanges(store,actor,{ca_orders:delta({id:'wrong',location:'A',type:'Tech Fix Service',username:'client',appliance:'washer'})}));
    applyChanges(store,actor,{ca_tasks:delta({id:'new',orderId:'purchase',appliance:'washer',assignedTo:'ac-tech'}),
        ca_orders:delta({id:'purchase',location:'B',type:'Tech Fix Service',username:'client',appliance:'washer',paymentStatus:'approved'})});
    const view=project(store,actor);
    assert.equal(view.data.ca_orders.length,3);
    assert.equal(store.other.ca_tasks[0].assignedTo,'');
    assert.equal(store.other.ca_orders[0].paymentStatus,'none');
    assert.equal(store.ac.ca_tasks.length,1);
    assert.throws(()=>applyChanges(store,actor,{ca_orders:delta({id:'o3',username:'client'})}));
});
test('browser counters, revenue, filters, assignment and exports all consume the same data',()=>{
    const source=readFileSync(new URL('../js/script.js',import.meta.url),'utf8');
    for (const [i,section,expected] of [[0,'ac',100],[1,'other',75],[2,'other',75]]) {
        const store=fixture(), snapshot=project(store,account(store,i,section));
        const element={classList:{add(){},remove(){},toggle(){},contains(){return false}},getAttribute(){},style:{},querySelectorAll(){return []},addEventListener(){},dataset:{}};
        const st={getItem(){return null},setItem(){},removeItem(){}};
        const ctx={console,sessionStorage:st,localStorage:st,document:{...element,documentElement:element,body:element,
            readyState:'loading',getElementById:()=>null,querySelector(){return null}},
            matchMedia:()=>({matches:true,addEventListener(){}}),addEventListener(){},setInterval(){},setTimeout(){},clearTimeout(){},
            MutationObserver:class {observe(){}},navigator:{},location:{hash:''},snapshot,TextEncoder};
        ctx.window=ctx;
        const result=runInNewContext(source + '\n' + [
            'acceptSnapshot(snapshot);',
            'showToast = renderAdminDashboard = () => {};',
            'reassignTask(state.tasks[0].id,"invalid","technician");',
            '({total:getAllRevenue(), counts:getTaskCounts(), exports:getExportOrders("","").map(o=>o.id),',
            ' types:availableAppliances(),first:state.tasks[0].assignedTo,',
            ' assignment:buildTaskRow(state.tasks[0],state.users.filter(u=>u.role==="technician"),true),',
            ' classify:["freezer","ثلاجة","غسالة","سخان","water cooler","تكييف",""].map(productType => isNonAcAppliance({productType}))})'
        ].join('\n'),ctx);
        assert.equal(result.total,expected);
        assert.equal(result.counts.open,1);
        assert.equal(result.first,section==='ac'?'ac-tech':'ot-tech');
        assert.equal(result.types.includes('ac'),section==='ac');
        assert.equal(result.exports.length,section==='ac'?2:1);
        assert.doesNotMatch(result.assignment,section==='ac'?/ot-tech|ot-helper|manager/:/ac-tech|ac-helper|manager/);
        assert.match(result.assignment,section==='ac'?/ac-helper/:/ot-helper/);
        assert.deepEqual([...result.classify],['freezer','ثلاجة','غسالة','سخان','water cooler','تكييف',''].map(productType=>sectionOf({productType})==='other'));
    }
});

test('admin switch flushes pending saves and restores the selected tab without leaking into another account',async()=>{
    const source=readFileSync(new URL('../js/script.js',import.meta.url),'utf8');
    const store=fixture();
    const sessions=new Map(), local=new Map([['ca_tasks','["old data"]']]);
    const storage=values=>({getItem:key=>values.get(key)||null,setItem:(key,value)=>values.set(key,value),removeItem:key=>values.delete(key)});
    const userTab=async (id,restore=false)=>{
        let reloads=0;
        const e={classList:{add(){},remove(){},toggle(){},contains(){return false}},getAttribute(){},style:{},querySelectorAll(){return []},addEventListener(){},dataset:{},setAttribute(){}};
        const box={buttons:[],get children(){return this.buttons},get childElementCount(){return this.buttons.length},
            replaceChildren(){this.buttons=[]},appendChild(btn){this.buttons.push(btn)},setAttribute(){}};
        const ctx={console,sessionStorage:storage(sessions),localStorage:storage(local),
            document:{...e,documentElement:e,body:e,readyState:'loading',createElement:()=>({...e}),
                getElementById:key=>key==='serviceSwitcher'?box:null,querySelector(){return null}},
            matchMedia:()=>({matches:true}),addEventListener(){},setInterval(){},setTimeout(){},clearTimeout(){},
            MutationObserver:class {observe(){}},navigator:{},location:{hash:'#products',reload(){reloads++}},TextEncoder,
            supabase:{createClient(){return {functions:{invoke:async(_,opts)=>{
                const {section,changes,action}=opts.body;
                const actor=account(store,id,section);
                if(action==='write') applyChanges(store,actor,changes);
                return {data:structuredClone({...project(store,actor),revision:'test'})};
            }}}}}};
        ctx.window=ctx;
        const api=runInNewContext(source+`
            getCurrentViewId = () => location.hash.slice(1);
            renderApp = renderServiceSwitcher;
            navigateTo = view => { location.hash = '#' + view; renderServiceSwitcher(); };
            ({beginSession,restoreSession,renderServiceSwitcher,switchService,state,saveState,cloud,navigateTo})`,ctx);
        if(restore)await api.restoreSession(); else await api.beginSession();
        api.renderServiceSwitcher();
        return {api,box,reloads:()=>reloads};
    };
    const first=await userTab(1);
    assert.equal(first.box.buttons.length,2);
    const button=first.box.buttons[0];
    for(const view of ['home','reviews']) {
        first.api.navigateTo(view);
        assert.equal(first.box.hidden,true);
        await first.api.switchService('other');
        assert.equal(first.api.cloud.section,'ac');
    }
    first.api.navigateTo('products');
    assert.equal(first.box.hidden,false);
    first.api.state.tasks[0].title='Saved before switch';
    first.api.saveState();
    await first.api.switchService('other');
    assert.equal(first.reloads(),0);
    assert.equal(first.api.cloud.section,'other');
    assert.equal(first.box.buttons[0],button);
    assert.equal(store.ac.ca_tasks[0].title,'Saved before switch');
    assert.equal(local.has('ca_tasks'),false);
    const second=await userTab(1,true);
    assert.equal(second.api.cloud.section,'other');
    assert.equal(second.api.state.tasks.some(t=>t.id==='t1'),false);
    const restricted=await userTab(2);
    assert.equal(restricted.box.buttons.length,0);
    assert.equal(restricted.box.hidden,true);
    await restricted.api.switchService('ac');
    assert.equal(restricted.reloads(),0);
    assert.equal(restricted.api.cloud.section,'other');
});

test('new technician and assistant accounts join the creating section only',()=>{
    const store=fixture(),actor=account(store,2);
    const members=['technician','assistant'].map(position=>({id:'new-'+position,username:'new-'+position,position,role:'technician',access:'both'}));
    applyChanges(store,actor,{ca_users:delta(...members)},Object.fromEntries(members.map(u=>[emailFor(u.username),'uid-'+u.id])));
    const ac=project(store,account(store,0,'ac')).data.ca_users;
    assert.ok(!ac.some(u=>u.id.startsWith('new-')));
    assert.equal(project(store,actor).data.ca_users.filter(u=>u.id.startsWith('new-')).length,2);
    applyChanges(store,actor,{ca_tasks:delta({...store.other.ca_tasks[0],assignedTo:'new-technician',assistantTo:'new-assistant'})});
    assert.equal(store.other.ca_tasks[0].assignedTo,'new-technician');
});

test('both full admins can set service access, restricted admin manages Other technicians only',()=>{
    const store=fixture();
    const other=account(store,2);
    const edit=(actor,id,fields)=>applyChanges(store,actor,{ca_users:delta({...users[id],...fields})});
    edit(other,4,{name:'Other technician'});
    assert.equal(store.directory[4].name,'Other technician');
    assert.throws(()=>edit(other,4,{serviceAccess:'both'}),/denied/);
    assert.throws(()=>edit(other,3,{serviceAccess:'other'}),/denied/);
    edit(account(store,1,'ac'),3,{serviceAccess:'both'});
    const tech=store.directory[3];
    assert.equal(tech.access,'both');
    assert.equal(editableAccount(other,tech),false);
    assert.throws(()=>edit(other,3,{name:'Overwritten'}),/denied/);
    assert.throws(()=>applyChanges(store,other,{ca_users:{put:[],remove:[tech.id]}}),/denied/);
    const shared=project(store,other).data.ca_users.find(u=>u.id===tech.id);
    assert.ok(shared);
    assert.ok(!shared.serviceAccess && !shared.manageable && !shared.access);
    const task=store.other.ca_tasks[0];
    applyChanges(store,other,{ca_tasks:delta({...task,assignedTo:tech.username})});
    const main=account(store,0,'ac');
    assert.deepEqual(serviceKeys(main,{ca_users:{}}).extra,['other']);
    assert.equal(project(store,main).data.ca_users.find(u=>u.id===tech.id).serviceAccess,'both');
    edit(main,3,{serviceAccess:'ac'});
    assert.equal(store.other.ca_tasks[0].assignedTo,'');
    assert.equal(store.other.ca_tasks[0].assistantTo,'ot-helper');
    assert.equal(store.ac.ca_tasks[0].assignedTo,tech.username);
    assert.throws(()=>account(store,3,'other'));
    assert.throws(()=>edit(main,3,{serviceAccess:'invalid'}),/denied/);
});

test('shared technicians receive their own work across both teams and updates stay with the source job',()=>{
    const store=fixture();
    const actor=account(store,3);
    const ids=()=>project(store,actor).data.ca_tasks.map(t=>t.id);
    assert.deepEqual(ids(),['t1']);
    actor.user.access='both';
    store.ac.ca_tasks[0].orderId='o1';
    const ot=store.other.ca_tasks[0];
    Object.assign(ot,{assignedTo:'ac-tech',orderId:'o2'});
    const view=project(store,actor);
    assert.ok(view.combinedTasks);
    assert.deepEqual(ids(),['t1','t2']);
    assert.deepEqual(view.data.ca_orders.map(o=>o.id),['o1','o2']);
    assert.ok(serviceKeys(actor).read.includes('other'));
    const ac=structuredClone(store.ac);
    applyChanges(store,actor,{ca_orders:delta({...store.other.ca_orders[0],status:'In Progress'}),
        ca_tasks:delta({...ot,status:'In Progress'})});
    assert.deepEqual(ac,store.ac);
    assert.equal(store.other.ca_orders[0].status,'In Progress');
    assert.equal(store.other.ca_tasks[0].status,'In Progress');
    assert.throws(()=>applyChanges(store,actor,{ca_tasks:delta({...store.other.ca_tasks[1],status:'Open'})}),/denied/);
    assert.throws(()=>applyChanges(store,actor,{ca_tasks:delta({...ot,appliance:'ac'})}),/denied/);
    assert.throws(()=>applyChanges(store,actor,{ca_tasks:{put:[],remove:['t2']}}),/denied/);
    applyChanges(store,account(store,0,'ac'),{ca_users:delta({...users[3],serviceAccess:'other'})});
    assert.throws(()=>account(store,3,'ac'),/denied/);
    assert.deepEqual(project(store,account(store,3)).data.ca_tasks.map(t=>t.id),['t2']);
    assert.equal(store.ac.ca_tasks[0].assignedTo,'');
});

test('CS defaults to both, can be limited, and only publishes its own live point to authorized maps',()=>{
    const store=fixture(), admin=account(store,1,'other');
    const cs={username:'agent',id:'agent-id',role:'hr',name:'Service'};
    applyChanges(store,admin,{ca_users:delta(cs)},{[emailFor(cs.username)]:'auth-cs'});
    const authCS={id:'auth-cs',email:emailFor(cs.username)};
    const actor=actorFor(store.directory,authCS,'ac');
    assert.ok(project(store,actor).canSwitch);
    assert.equal(actorFor(store.directory,authCS,'other').section,'other');
    const point={id:cs.username,lat:30,lng:31,accuracy:10,at:'2100-01-01',private:'unused'};
    const share=record=>applyChanges(store,actor,{ca_live_locations:delta(record)});
    assert.throws(()=>share({...point,id:'ac-tech'}),/denied/);
    assert.throws(()=>share({...point,lat:95}),/denied/);
    assert.throws(()=>applyChanges(store,actor,{ca_users:delta({...cs,role:'executive'})}),/denied/);
    assert.deepEqual(serviceKeys(actor,{ca_live_locations:{}}).extra,['other']);
    share(point);
    for (const section of ['ac','other']) {
        const p=project(store,account(store,0,section)).data.ca_live_locations.find(l=>l.id===cs.username);
        assert.equal(p.lat,30);
        assert.notEqual(p.at,point.at);
        assert.equal(p.private,undefined);
    }
    assert.equal(project(store,account(store,3)).data.ca_live_locations.length,1);
    assert.ok(!project(store,{user:{...cs,username:'colleague'},section:'ac'}).data.ca_live_locations.some(l=>l.id===cs.username));
    applyChanges(store,actor,{ca_live_locations:{put:[],remove:[cs.username]}});
    assert.ok(![...store.ac.ca_live_locations,...store.other.ca_live_locations].some(l=>l.id===cs.username));
    share(point);
    applyChanges(store,admin,{ca_users:delta({...cs,serviceAccess:'ac'})});
    assert.throws(()=>actorFor(store.directory,authCS,'other'),/denied/);
    assert.ok(!store.other.ca_live_locations.some(l=>l.id===cs.username));
    assert.ok(store.ac.ca_live_locations.some(l=>l.id===cs.username));
});

function reviewedStore() {
    const store=fixture();
    store.site.ca_about_videos=[{id:'v1',title:'First',url:'https://example.org/1.mp4',addedBy:'private'}];
    store.other_site.ca_about_videos=[{id:'v2',title:'Next',url:'https://example.org/2.mp4'}];
    store.ac.ca_orders[0].customerFeedback={rating:5,message:'Excellent',submittedDate:'2026-12-01',privateNote:'private'};
    store.ac.ca_orders[1].customerFeedback={rating:3,message:'Hidden',hidden:true};
    store.other.ca_orders[0].customerFeedback={rating:0,message:'Needs work',submittedAt:'2026-12-03T09:00:00Z'};
    return store;
}

test('one anonymous feed for guests, customers and staff, separate from private order history',()=>{
    const store=reviewedStore();
    const guest=reviewFeed(store);
    assert.deepEqual(guest.ratings.map(r=>r.rating),[0,5]);
    assert.deepEqual(guest.videos.map(v=>v.id),['v1','v2']);
    assert.doesNotMatch(JSON.stringify(guest),/Hidden|orderId|source|private|client|username|addedBy|status/);
    for(const actor of [account(store,7),account(store,8),account(store,3),account(store,4)]) {
        assert.deepEqual(reviewFeed(store,actor),guest);
    }
    const customer=project(store,account(store,8)).data;
    assert.deepEqual(customer.ca_orders.map(o=>o.id),['o3']);
    assert.equal(customer.ca_about_videos,undefined);
    const admin=reviewFeed(store,account(store,0,'ac'));
    assert.deepEqual(admin,reviewFeed(store,account(store,0,'other')));
    assert.deepEqual(admin.ratings.map(r=>r.orderId),['o2','o1']);
    const limited=reviewFeed(store,account(store,2));
    assert.deepEqual(limited.ratings[1],guest.ratings[1]);
    assert.deepEqual(limited.videos[0],guest.videos[0]);
    assert.equal(limited.ratings[0].orderId,'o2');
});

test('moderation checks the actual source and preserves the original feedback and all unrelated rows',()=>{
    const store=reviewedStore(),limited=account(store,2),both=account(store,0,'other');
    const other=structuredClone(store.other);
    assert.throws(()=>moderateReview(store.ac,limited,'ac','rating','o1'),/denied/);
    assert.throws(()=>moderateReview(store.site,limited,'ac','video','v1'),/denied/);
    assert.throws(()=>moderateReview(store.other,account(store,7),'other','rating','o2'),/denied/);
    const stale=structuredClone(store.ac.ca_orders[0]);
    moderateReview(store.ac,both,'ac','rating','o1');
    moderateReview(store.site,both,'ac','video','v1');
    applyChanges(store,account(store,0,'ac'),{ca_orders:delta({...stale,status:'Delivered'})});
    assert.equal(store.ac.ca_orders[0].customerFeedback.message,'Excellent');
    assert.deepEqual(reviewFeed(store).ratings.map(r=>r.rating),[0]);
    assert.deepEqual(reviewFeed(store).videos.map(v=>v.id),['v2']);
    assert.deepEqual(store.other,other);
});

test('feedback requires a completed order and a valid 0–5 score, and cannot be resubmitted or unhidden',()=>{
    const store=fixture(), client=account(store,7);
    const order=store.other.ca_orders[0];
    order.type='Tech Fix Service';
    store.other.ca_tasks[0].orderId=order.id;
    const rate=rating=>applyChanges(store,client,{ca_orders:delta({...order,customerFeedback:{
        rating,message:'OK',status:'Done - Satisfied',hidden:true,submittedAt:'2099-01-01'}})});
    assert.throws(()=>rate(5),/denied/);
    store.other.ca_tasks[0].status='Done';
    for(const n of [-1,1.5,6,'4']) assert.throws(()=>rate(n),/denied/);
    rate(0);
    assert.equal(reviewFeed(store).ratings[0].rating,0);
    assert.notEqual(reviewFeed(store).ratings[0].date,'2099-01-01');
    moderateReview(store.other,account(store,2),'other','rating',order.id);
    assert.throws(()=>rate(4),/denied/);
    assert.deepEqual(reviewFeed(store).ratings,[]);
});

test('the storefront combines published products and services while edits and purchases stay in their section',()=>{
    const store=fixture(),actor=account(store,2);
    const product={id:'p-other-1',appliance:'washer',name:'Washer',price:500};
    const service={id:'s-other-1',appliance:'washer',name:'Inspection'};
    applyChanges(store,actor,{ca_products:delta(product),ca_services:delta(service)});
    assert.deepEqual(storefront(store).ca_products.map(p=>p.id),['AC-catalog','p-other-1']);
    assert.deepEqual(project(store,actor).data.ca_products,[product]);
    assert.deepEqual(project(store,account(store,0,'ac')).data.ca_products,store.site.ca_products);
    assert.throws(()=>applyChanges(store,actor,{ca_products:delta({...product,appliance:'ac'})}),/denied/);
    const buy=amount=>applyChanges(store,account(store,7),{ca_orders:delta({
        id:'sale',catalogId:product.id,username:'client',appliance:'washer',type:'Product',amount
    })});
    assert.throws(()=>buy(10),/denied/);
    buy(500);
    assert.equal(store.other.ca_orders[0].itemTitle,product.name);
    assert.ok(!store.ac.ca_orders.some(o=>o.id==='sale'));
});

test('shared routes render the same English and Arabic content, with public video links and no writes',async()=>{
    const source=readFileSync(new URL('../js/script.js',import.meta.url),'utf8');
    const store=reviewedStore();
    store.ac.ca_orders[0].customerFeedback.message='<b>text</b>';
    const storage={getItem:()=>null,setItem(){},removeItem(){}};
    for (const lang of ['en','ar']) {
        let home;
        for(const actor of [null,account(store,8),account(store,0,'ac'),account(store,0,'other'),account(store,2)]) {
            const snapshot=actor?project(store,actor):{data:storefront(store)};
            const nodes={};
            const element=()=>({dataset:{},style:{},innerHTML:'',children:[],appendChild(v){this.children.push(v)},
                replaceChildren(){this.children=[];this.innerHTML=''},setAttribute(){},getAttribute(){},
                querySelectorAll:()=>[],addEventListener(){},classList:{add(){},remove(){},toggle(){},contains(){return false}}});
            for(const id of ['aboutRatings','aboutVideos','serviceSwitcher','view-reviews']) nodes[id]=element();
            const ctx={console,sessionStorage:storage,localStorage:storage,document:{...element(),body:element(),documentElement:element(),
                readyState:'loading',getElementById:id=>nodes[id]||null,querySelector:()=>null,createElement:element},
                matchMedia:()=>({matches:true}),addEventListener(){},setInterval(){},setTimeout(){},clearTimeout(){},
                MutationObserver:class {observe(){}},navigator:{},location:{hash:'#reviews'},TextEncoder,
                supabase:{createClient:()=>({functions:{invoke:async(_,opts)=>{
                    assert.equal(opts.body.action,'reviews');
                    return {data:reviewFeed(store,actor)};
                }}})}};
            ctx.window=ctx;
            const app=runInNewContext(source+`
                ({acceptSnapshot,renderReviewsPage,renderServiceSwitcher,state,cloud,
                  home:()=>['hero_title_1','hero_title_2','btn_explore_ac','footer_rights'].map(k=>t(k)).join(' '),
                  focus:id=>{videoFocusId=id}, dirty:()=>changesSince(cloud.base,cloud.values)})`,ctx);
            app.acceptSnapshot(snapshot);
            app.state.currentLang=lang;
            home??=app.home();
            assert.equal(app.home(),home);
            app.renderServiceSwitcher();
            assert.equal(nodes.serviceSwitcher.hidden,true);
            const before=JSON.stringify(app.state.orders);
            await app.renderReviewsPage();
            assert.match(nodes.aboutRatings.innerHTML,/2\.5/);
            assert.match(nodes.aboutRatings.innerHTML,/&lt;b&gt;text&lt;\/b&gt;/);
            assert.doesNotMatch(nodes.aboutRatings.innerHTML,/Hidden/);
            assert.equal((nodes.aboutRatings.innerHTML.match(/data-source=/g)||[]).length,actor?.user.access==='both'?2:actor?.user.role==='executive'?1:0);
            assert.match(nodes.aboutVideos.innerHTML,/First/);
            assert.match(nodes.aboutVideos.innerHTML,/Next/);
            app.focus('v2');
            await app.renderReviewsPage();
            assert.equal(nodes.aboutRatings.innerHTML,'');
            assert.doesNotMatch(nodes.aboutVideos.innerHTML,/First/);
            assert.match(nodes.aboutVideos.innerHTML,/Next/);
            assert.equal(JSON.stringify(app.state.orders),before);
            assert.equal(Object.keys(app.dirty()).length,0);
        }
    }
});
