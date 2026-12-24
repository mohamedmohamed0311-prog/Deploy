// The browser receives only authorized operational records. The public reviews
// page has a separate read model and never supplies rows for an order write.
const sections = ['ac', 'other'];
const publicKeys = ['ca_products','ca_services','ca_policies','ca_contact','ca_about_videos'];
const catalogKeys = ['ca_products','ca_services'];
const applianceTypes = ['fridge','freezer','washer','heater','cooler'];
const catalogFor = (store,section) => section === 'other' ? store.other_site : store.site;

// Only published entries are combined on the customer-facing storefront.
// Staff always receive the catalog of their active section.
export function storefront(store) {
    const out = pick(store.site,publicKeys);
    for (const key of catalogKeys) {
        out[key] = [...(out[key] || []), ...(store.other_site?.[key] || [])];
    }
    // Videos are returned with reviews, without uploader details.
    delete out.ca_about_videos;
    return out;
}
const listKeys = ['ca_orders','ca_tasks','ca_customer_folders','ca_custom_jobs','ca_import_ledger','ca_live_locations','ca_cs_chats'];
const login = s => String(s || '').trim().toLowerCase();
const admin = u => ['head-admin','executive'].includes(u?.role);
const manager = u => admin(u) || u?.role === 'hr';
const worker = u => u?.role === 'technician';
const linked = (t,u) => !!u && (t.assignedTo === u.username || t.assistantTo === u.username);
const byId = rows => new Map(rows.map(r => [r.id,r]));
const usable = (u,assistant) => worker(u) && (assistant ? u.position === 'assistant' : !u.position || u.position === 'technician');
const belongs = (u,section) => u.access === 'both' || u.access === section;
const pick = (row,keys) => Object.fromEntries(keys.filter(k => Object.hasOwn(row,k)).map(k => [k,row[k]]));
const phone = s => String(s || '').replace(/\D/g,'').slice(-10);
const matchesPhone = (u,f) => phone(f.phone).length >= 7 && [u.whatsapp,u.contactPhone].some(p => phone(p) === phone(f.phone));
const profileFields = ['id','username','name','role','position','category','joinedDate','whatsapp','contactPhone','photo'];
export function requireAccess(ok) {
    if (!ok) throw new Error('denied');
}

const validRating = n => Number.isInteger(n) && n >= 0 && n <= 5;
const canModerate = (actor,section) => admin(actor?.user) && belongs(actor.user,section);
export function reviewFeed(store,actor = null) {
    const ratings = [], videos = [];
    for (const section of sections) {
        const edit = canModerate(actor,section);
        for (const order of store[section].ca_orders) {
            const fb = order.customerFeedback;
            if (!fb || fb.hidden || !validRating(fb.rating)) continue;
            const date = fb.submittedAt || fb.submittedDate || order.date;
            ratings.push({
                rating:fb.rating, message:typeof fb.message === 'string' ? fb.message : '',
                date:typeof date === 'string' && Number.isFinite(Date.parse(date)) ? date : '',
                ...(edit ? {source:section,orderId:order.id} : {})
            });
        }
        for (const video of catalogFor(store,section)?.ca_about_videos || []) {
            if (!video?.url || !/^[\w-]+$/.test(video.id)) continue;
            videos.push({...pick(video,['id','title','url']), ...(edit ? {source:section} : {})});
        }
    }
    ratings.sort((a,b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0));
    return {ratings,videos};
}

// Only return the row being updated. The source may differ from the current
// dashboard for a dual admin, so always check the actual target membership.
export function moderateReview(row,actor,section,kind,id) {
    requireAccess(sections.includes(section) && canModerate(actor,section) && typeof id === 'string' && id);
    if (kind === 'video') {
        requireAccess(row.ca_about_videos.some(v => v.id === id));
        row.ca_about_videos = row.ca_about_videos.filter(v => v.id !== id);
    } else {
        requireAccess(kind === 'rating');
        const feedback = row.ca_orders.find(o => o.id === id)?.customerFeedback;
        requireAccess(feedback && validRating(feedback.rating));
        feedback.hidden = true;
        feedback.hiddenAt = new Date().toISOString();
    }
}
export function emailFor(username) {
    const s = login(username);
    return (/^[ -~]+$/.test(s) ? s : 'u' + Array.from(new TextEncoder().encode(s), b => b.toString(16).padStart(2,'0')).join('')) + '@acsite.local';
}

export function sectionOf(job) {
    if (job.appliance === 'ac') return 'ac';
    if (applianceTypes.includes(job.appliance)) return 'other';
    const type = String(String(job.productType || '').trim() || job.servicesType || job.arabiServiceType || '').toLowerCase().replace(/[-_]+/g,' ');
    return /freezer|فريزر|fridge|refrigerator|ثلاج|تلاج|\bwasher\b|washing machine|غسال|heater|سخان|water\s*(cooler|cooling|dispenser)|مبرد\s*(ال)?مي|كولدير/.test(type) ? 'other' : 'ac';
}

function releaseInvalid(section,users) {
    const team = new Map(users.filter(u => belongs(u,section.name) && worker(u)).map(u => [u.username,u]));
    section.ca_live_locations = section.ca_live_locations.filter(l => team.has(l.id));
    for (const task of section.ca_tasks) {
        if (task.status === 'Done') continue; // historical attribution stays with the job
        const current = task.assignedTo || task.assistantTo;
        if (task.assignedTo && !usable(team.get(task.assignedTo),false)) {
            task.assignedTo = '';
            task.assignedBy = null;
        }
        if (task.assistantTo && !usable(team.get(task.assistantTo),true)) {
            task.assistantTo = '';
            task.assistantBy = null;
        }
        if (current && !task.assignedTo && !task.assistantTo) {
            task.status = 'Open';
            task.unassignedSince = new Date().toISOString();
        }
    }
}

export function actorFor(directory,auth,requested) {
    const user = directory.find(u => u.authId && u.authId === auth.id);
    requireAccess(user && emailFor(user.username) === auth.email);
    if (user.role === 'customer') requireAccess(requested == null);
    const section = user.role === 'customer' ? null : requested || (user.access === 'both' ? 'ac' : user.access);
    requireAccess(section === null ? user.role === 'customer' : sections.includes(section) && belongs(user,section));
    return {user,section};
}

export function registerCustomer(directory,auth) {
    const meta = auth.user_metadata || {};
    const username = String(meta.username || '').trim();
    requireAccess(username && emailFor(username) === auth.email && !directory.some(u => emailFor(u.username) === auth.email || u.authId === auth.id));
    directory.push({id:auth.id, authId:auth.id, username, name:String(meta.name || username), role:'customer',
        whatsapp:String(meta.whatsapp || ''), contactPhone:String(meta.contactPhone || ''), membership:[],
        joinedDate:new Date().toISOString().slice(0,10)});
}

function visible(u,section) {
    return u.role === 'customer' ? u.membership.includes(section) : belongs(u,section);
}
export function project(store,actor) {
    const {user,section} = actor;
    const profile = pick(user,profileFields);
    const view = {profile, section, canSwitch:user.access === 'both', data:{}};
    const out = view.data;
    if (section === null) {
        Object.assign(out,storefront(store),{ca_users:[profile],ca_orders:[],ca_tasks:[],ca_cs_chats:[],ca_customer_folders:[]});
        out.ca_booking_areas = store.other.ca_areas;
        for (const s of sections) {
            const db = store[s];
            const orders = db.ca_orders.filter(o => login(o.username) === login(user.username));
            const ids = new Set(orders.map(o => o.id));
            out.ca_orders.push(...orders);
            out.ca_tasks.push(...db.ca_tasks.filter(t => ids.has(t.orderId)).map(t =>
                pick(t,['id','orderId','assignedTo','assistantTo','status','phase','title','appliance','createdAt','completedAt','parentTaskId','handedOff'])));
            out.ca_cs_chats.push(...db.ca_cs_chats.filter(c => c.customerUserId === user.id).map(c => ({...c,serviceSection:s})));
            if (s === 'ac') {
                out.ca_customer_folders = db.ca_customer_folders.filter(f => user.membership.includes('ac') &&
                    matchesPhone(user,f) && f.insurance && (f.accountId === user.id ||
                        orders.some(o => o.type === 'Insurance' && o.status === 'Approved')))
                    .map(f => pick(f,['id','phone','insurance','name']));
                if (db.ca_areas) out.ca_areas = db.ca_areas;
            }
        }
        out.ca_orders.sort((a,b) => String(b.createdAt || b.date).localeCompare(String(a.createdAt || a.date)));
        return view;
    }
    const db = store[section];
    Object.assign(out,pick(catalogFor(store,section) || {},publicKeys));
    out.ca_users = store.directory.filter(u => visible(u,section) && (manager(user) || u.role !== 'customer')).map(u => ({
        ...pick(u,profileFields), ...(editableAccount(actor,u) ? {manageable:true} : {})
    }));
    if (manager(user)) {
        Object.assign(out,pick(db,[...listKeys,'ca_areas','ca_revenue_reset_baseline']));
    } else if (worker(user)) {
        out.ca_tasks = db.ca_tasks.filter(t => linked(t,user));
        const orders = new Set(out.ca_tasks.map(t => t.orderId));
        out.ca_orders = db.ca_orders.filter(o => orders.has(o.id));
        out.ca_live_locations = db.ca_live_locations.filter(l => l.id === user.username);
    }
    return view;
}

function patchList(rows,delta,convert) {
    const map = byId(rows);
    for (const id of delta.remove) {
        requireAccess(map.has(id));
        convert(null,map.get(id));
        map.delete(id);
    }
    const added = [];
    for (const item of delta.put) {
        requireAccess(typeof item.id === 'string' && item.id);
        const prior = map.get(item.id);
        const updated = convert(item,prior);
        if (!prior) added.push(updated);
        else map.set(item.id,updated);
    }
    return added.concat([...map.values()]);
}
export function editableAccount(actor,target) {
    return admin(actor.user) && target && visible(target,actor.section) &&
        target.id !== actor.user.id && target.access !== 'both' &&
        (!admin(target) || actor.user.access === 'both') && target.role !== 'head-admin';
}
function changeDirectory(store,actor,delta,bindings) {
    const {user,section} = actor;
    requireAccess(admin(user));
    // Removing a shared customer only removes this section's membership.
    const detach = new Set(delta.remove.filter(id => store.directory.some(u => u.id === id && u.membership?.length > 1)));
    for (const u of store.directory) if (detach.has(u.id)) {
        requireAccess(editableAccount(actor,u));
        u.membership = u.membership.filter(s => s !== section);
    }
    store.directory = patchList(store.directory,{...delta,remove:delta.remove.filter(id => !detach.has(id))},(item,old) => {
        if (old) requireAccess(editableAccount(actor,old));
        if (!item) return null;
        requireAccess(['customer','technician','admin','executive','hr'].includes(item.role));
        requireAccess(item.role !== 'executive' || user.access === 'both');
        const row = pick(item,profileFields);
        if (old) {
            requireAccess(old.username === row.username && old.role !== 'customer');
            requireAccess(row.role !== 'customer');
            return {...old,...row};
        }
        const email = emailFor(row.username);
        requireAccess(row.username && bindings[email] && !store.directory.some(u => emailFor(u.username) === email || u.authId === bindings[email]));
        return {...row,authId:bindings[email],access:section,...(row.role === 'customer' ? {membership:[section]} : {})};
    });
    requireAccess(new Set(store.directory.map(u => u.authId).filter(Boolean)).size === store.directory.filter(u => u.authId).length);
    releaseInvalid(store[section],store.directory);
}

export function moveWorker(store,actor,id) {
    const u = store.directory.find(p => p.id === id);
    requireAccess(actor.user.access === 'both' && editableAccount(actor,u) && worker(u));
    u.access = actor.section === 'ac' ? 'other' : 'ac';
    releaseInvalid(store[actor.section],store.directory);
}

function changeCustomer(store,user,key,item,old,db) {
    requireAccess(item);
    if (key === 'ca_orders') {
        requireAccess(login(item.username) === login(user.username));
        if (old) {
            requireAccess(login(old.username) === login(user.username));
            const fb = item.customerFeedback;
            requireAccess(!old.customerFeedback && fb && validRating(fb.rating) &&
                ['Product','Tech Fix Service'].includes(old.type) &&
                db.ca_tasks.some(t => t.orderId === old.id && t.status === 'Done') &&
                ['Done - Satisfied','Done - Issue Remains'].includes(fb.status) &&
                typeof fb.message === 'string' && fb.message.length <= 2000);
            return {...old,customerFeedback:{...pick(fb,['status','rating','message']),submittedAt:new Date().toISOString()}};
        }
        requireAccess(!item.customerFeedback);
        requireAccess(['Product','Tech Fix Service','Insurance'].includes(item.type));
        requireAccess(item.type !== 'Insurance' || db.name === 'ac');
        if (item.catalogId || (item.type === 'Product' && db.name === 'other')) {
            const product = item.type === 'Product';
            const list = catalogFor(store,db.name)[product ? 'ca_products' : 'ca_services'];
            const entry = list?.find(row => row.id === item.catalogId);
            requireAccess(entry && entry.id !== 's5' && (entry.appliance || 'ac') === item.appliance);
            if (product) {
                requireAccess(!entry.outOfStock && Number(entry.price) === Number(item.amount));
                item = {...item,itemTitle:entry.name,amount:Number(entry.price)};
            }
        }
        if (item.type === 'Tech Fix Service' && db.ca_areas) requireAccess(db.ca_areas.some(a => a.name === item.location));
        if (!user.membership.includes(db.name)) user.membership.push(db.name);
        return {...item,userId:user.id,username:user.username,paymentStatus:item.type === 'Tech Fix Service' ? 'none' : 'pending',
            status:item.type === 'Insurance' ? 'Pending' : item.type === 'Product' ? 'Pending Dispatch' : 'Inspection Requested'};
    }
    if (key === 'ca_tasks') {
        const order = db.ca_orders.find(o => o.id === item.orderId);
        requireAccess(!old && order && login(order.username) === login(user.username) &&
            !db.ca_tasks.some(t => t.orderId === item.orderId) && !item.parentTaskId && !item.source);
        return {...item,assignedTo:'',assistantTo:'',status:'Open',paymentStatus:'none',amountReceived:0};
    }
    requireAccess(key === 'ca_cs_chats' && (!old || old.customerUserId === user.id));
    const chat = {...old,...pick(item,['id','customerName','customerPhone','topic','createdAt','lastActivity','customerRating','ratingSkipped']),
        customerUserId:user.id, serviceSection:db.name, status:'open', answeredBy:old?.answeredBy || []};
    chat.messages = [...(old?.messages || []), ...item.messages.filter(m => m.from === 'customer' &&
        !old?.messages.some(prev => prev.from === 'customer' && prev.at === m.at && prev.text === m.text))];
    if (old?.status === 'closed' || item.status === 'closed') {
        chat.status = 'closed';
        chat.closedAt = old?.closedAt || item.closedAt;
        chat.closedBy = old?.closedBy || 'customer';
    }
    return chat;
}

function changeWorker(db,user,key,item,old) {
    if (key === 'ca_live_locations') {
        requireAccess((item || old).id === user.username);
        return item;
    }
    requireAccess(item);
    if (key === 'ca_orders') {
        requireAccess(old && db.ca_tasks.some(t => t.orderId === old.id && linked(t,user)));
        return {...old,...pick(item,['status','completedAt','completedDate'])};
    }
    requireAccess(key === 'ca_tasks');
    if (old) {
        requireAccess(linked(old,user) && item.orderId === old.orderId && item.parentTaskId === old.parentTaskId);
        for (const k of ['assignedTo','assistantTo']) requireAccess(item[k] === old[k] || (!item[k] && old[k] === user.username));
        requireAccess(item.paymentStatus !== 'approved' || old.paymentStatus === 'approved');
    } else {
        requireAccess(item.parentTaskId && db.ca_tasks.some(t => t.id === item.parentTaskId && linked(t,user)) &&
            !item.assignedTo && !item.assistantTo && item.status === 'Open');
    }
    return item;
}

function validateTask(db,directory,item,old) {
    if (!item) return;
    requireAccess(sectionOf(item) === db.name);
    if (item.orderId && item.orderId !== old?.orderId) requireAccess(db.ca_orders.some(o => o.id === item.orderId));
    if (item.parentTaskId && item.parentTaskId !== old?.parentTaskId) requireAccess(db.ca_tasks.some(t => t.id === item.parentTaskId));
    for (const field of ['assignedTo','assistantTo']) {
        if (!item[field] || (old?.status === 'Done' && item.status === 'Done' && item[field] === old[field])) continue;
        requireAccess(directory.some(u => u.username === item[field] && belongs(u,db.name) && usable(u,field === 'assistantTo')));
    }
}

export function applyChanges(store,actor,changes,bindings={}) {
    const {section,user} = actor;
    if (changes.ca_users) changeDirectory(store,actor,changes.ca_users,bindings);
    // Validate parent links against orders written in this same transaction.
    const keys = Object.keys(changes).filter(k => k !== 'ca_users').sort((a,b) => Number(b === 'ca_orders') - Number(a === 'ca_orders'));
    for (const key of keys) {
        const delta = changes[key];
        if (publicKeys.includes(key) || ['ca_revenue_reset_baseline','ca_areas'].includes(key)) {
            requireAccess(admin(user));
            const target = publicKeys.includes(key) ? catalogFor(store,section) : store[section];
            if (catalogKeys.includes(key)) {
                requireAccess(Array.isArray(delta.put) && Array.isArray(delta.remove) && !Object.hasOwn(delta,'value'));
                target[key] = patchList(target[key] || [],delta,(item,old) => {
                    if (!item) return null;
                    const prefix = key === 'ca_products' ? 'p' : 's';
                    if (!old) requireAccess(item.id.startsWith(section === 'other' ? prefix+'-other-' : prefix) &&
                        (section === 'other' ? /^[ps]-other-[a-z0-9-]+$/ : /^[ps][0-9]+$/).test(item.id));
                    requireAccess(section === 'other' ? applianceTypes.includes(item.appliance) : !item.appliance || item.appliance === 'ac');
                    return item;
                });
            } else {
                target[key] = Object.hasOwn(delta,'value') ? delta.value : patchList(target[key] || [],delta,i => i);
            }
            continue;
        }
        requireAccess(listKeys.includes(key) && Array.isArray(delta.put) && Array.isArray(delta.remove));
        if (!section) requireAccess(['ca_tasks','ca_orders','ca_cs_chats'].includes(key) && !delta.remove.length);
        for (const name of section ? [section] : sections) {
            const db = store[name];
            const put = section ? delta.put : delta.put.filter(i => (key === 'ca_cs_chats' ? i.serviceSection : sectionOf(i)) === name);
            if (!put.length && !delta.remove.length) continue;
            db[key] = patchList(db[key],{put,remove:delta.remove},(item,old) => {
                let next = item;
                if (!section) next = changeCustomer(store,user,key,item,old,db);
                else if (worker(user)) next = changeWorker(db,user,key,item,old);
                else requireAccess(manager(user) && (key !== 'ca_custom_jobs' || admin(user)));
                if (key === 'ca_tasks') validateTask(db,store.directory,next,old);
                if (key === 'ca_orders' && next) {
                    requireAccess(sectionOf(next) === name);
                    // A stale staff edit (e.g. payment approval) must never
                    // overwrite new customer feedback or unhide a review.
                    if (section) {
                        if (old?.customerFeedback) next.customerFeedback = old.customerFeedback;
                        else delete next.customerFeedback;
                    }
                }
                if (key === 'ca_cs_chats' && next) next.serviceSection = name;
                return next;
            });
        }
    }
}
