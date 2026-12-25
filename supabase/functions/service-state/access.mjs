// The browser receives only authorized operational records. The public reviews
// page has a separate read model and never supplies rows for an order write.
const sections = ['ac', 'other'];
const publicKeys = ['ca_products','ca_services','ca_policies','ca_contact','ca_about_videos'];
const catalogKeys = ['ca_products','ca_services'];
const applianceTypes = ['fridge','freezer','washer','heater','cooler'];
const catalogFor = (store,section) => section === 'other' ? store.other_site : store.site;

// Administrators can override the built-in copy. Apply the rename to those
// public text fields too, without changing media URLs or payment addresses.
function publicCopy(value) {
    if (Array.isArray(value)) return value.map(publicCopy);
    if (value && typeof value === 'object') return Object.fromEntries(
        Object.entries(value).map(([key,v]) => [key,publicCopy(v)]));
    if (typeof value !== 'string') return value;
    return value.replace(/Cooling Art|كولينج [اآ]رت/gi,'PROMEX')
        .replace(/(?:Protection )?Insurance\b/gi,'Warranty').replace(/تأمين(?: حماية)?/g,'ضمان');
}
function publishedText(out) {
    if (out.ca_policies) out.ca_policies = publicCopy(out.ca_policies);
    if (out.ca_services) out.ca_services = out.ca_services.map(s => {
        const entry = {...s};
        for (const k of ['name','desc','nameAr','descAr']) if (entry[k]) entry[k] = publicCopy(entry[k]);
        return entry;
    });
    return out;
}

// Only published entries are combined on the customer-facing storefront.
// Staff always receive the catalog of their active section.
export function storefront(store) {
    const out = pick(store.site,publicKeys);
    for (const key of catalogKeys) {
        out[key] = [...(out[key] || []), ...(store.other_site?.[key] || [])];
    }
    // Videos are returned with reviews, without uploader details.
    delete out.ca_about_videos;
    return publishedText(out);
}
const listKeys = ['ca_orders','ca_tasks','ca_customer_folders','ca_custom_jobs','ca_import_ledger','ca_live_locations','ca_cs_chats'];
const login = s => String(s || '').trim().toLowerCase();
const admin = u => ['head-admin','executive'].includes(u?.role);
const manager = u => admin(u) || u?.role === 'hr';
const worker = u => u?.role === 'technician';
const fieldStaff = u => worker(u) || u?.role === 'hr';
const fullAdmin = u => admin(u) && u.access === 'both';
const combinedWorker = u => worker(u) && u.access === 'both';
const linked = (t,u) => !!u && (t.assignedTo === u.username || t.assistantTo === u.username);
const byId = rows => new Map(rows.map(r => [r.id,r]));
const usable = (u,assistant) => worker(u) && (assistant ? u.position === 'assistant' : !u.position || u.position === 'technician');
const belongs = (u,section) => u.access === 'both' || u.access === section;
const pick = (row,keys) => Object.fromEntries(keys.filter(k => Object.hasOwn(row,k)).map(k => [k,row[k]]));
const phone = s => String(s || '').replace(/\D/g,'').slice(-10);
const matchesPhone = (u,f) => phone(f.phone).length >= 7 && [u.whatsapp,u.contactPhone].some(p => phone(p) === phone(f.phone));
const profileFields = ['id','username','name','role','position','category','joinedDate','whatsapp','contactPhone','photo'];
const imported = row => ['arabi','sheet'].includes(row?.source);
const warrantyOrder = row => ['Insurance','Warranty'].includes(row?.type);
const planOf = row => row?.warranty ?? row?.insurance;

// Translate the previous storage format at the boundary. Old orders and plans
// remain readable without a bulk rewrite or a second copy of the payment log.
function warrantyFields(row) {
    if (!row) return row;
    const result = {...row};
    for (const suffix of ['','Month','UnitRef','Paid']) {
        if (!Object.hasOwn(result,'insurance'+suffix)) continue;
        result['warranty'+suffix] ??= result['insurance'+suffix];
        delete result['insurance'+suffix];
    }
    if (warrantyOrder(row)) {
        result.type = 'Warranty';
        if (result.itemTitle) result.itemTitle = String(result.itemTitle).replace(/^(?:Protection )?Insurance\b/i,'Warranty');
    }
    return result;
}

const cairoDate = new Intl.DateTimeFormat('en-CA',{timeZone:'Africa/Cairo',year:'numeric',month:'2-digit',day:'2-digit'});
function dailyCollections(db,users) {
    const totals = {};
    function add(value,when) {
        const amount = Number(value);
        if (!(amount > 0) || !Number.isFinite(amount) || !when) return;
        const parsed = new Date(when);
        if (!Number.isFinite(parsed.getTime())) return;
        const day = /^\d{4}-\d\d-\d\d$/.test(when) ? when : cairoDate.format(parsed);
        totals[day] = (totals[day] || 0) + amount;
    }
    const repairs = new Set();
    for (const o of db.ca_orders) {
        if (o.type === 'Tech Fix Service') repairs.add(o.id);
        if (warrantyOrder(o)) {
            if (o.status === 'Approved') add(o.amount,o.approvedAt || o.date);
        } else if (o.paymentStatus === 'approved') add(o.amount,o.paymentDecidedAt || o.date);
    }
    for (const t of db.ca_tasks) {
        if (t.status === 'Done' && t.orderType === 'Tech Fix Service' && t.paymentStatus === 'approved' &&
            (imported(t) || repairs.has(t.orderId))) add(t.amountReceived,t.paymentDecidedAt || t.completedDate);
    }
    const staff = new Set(users.filter(u => u.role !== 'customer').map(u => login(u.username)));
    for (const folder of db.ca_customer_folders) {
        const plan = planOf(folder);
        for (const p of Object.values(plan?.payments || {})) {
            if (p?.paid && p.via !== 'customer' && staff.has(login(p.by))) add(p.amount || plan.amount,p.paidAt || p.updatedAt);
        }
    }
    return totals;
}

const financialField = key => /^(?:amount|payment|gateway|transaction|approved|rejected|receipt|warranty|insurance|revenue|collected|cash)/i.test(key);
const operationalRow = row => Object.fromEntries(Object.entries(row).filter(([key]) => !financialField(key)));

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
    const team = new Map(users.filter(u => belongs(u,section.name) && fieldStaff(u)).map(u => [u.username,u]));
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
            task.assignedAt = task.acceptedBy = task.acceptedAt = task.acceptedLocation = null;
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

// Only fetch the second operational row when it participates in this request.
// A shared technician's feed depends on both versions even when just polling.
export function serviceKeys({user,section},changes) {
    if (!section) return {read:['ac','other','site','other_site'],extra:[]};
    const read = [section,section === 'ac' ? 'site' : 'other_site'];
    const extra = [];
    const other = section === 'ac' ? 'other' : 'ac';
    if (combinedWorker(user)) read.push(other);
    else if ((fullAdmin(user) && changes?.ca_users) ||
        (user.role === 'hr' && user.access === 'both' && changes?.ca_live_locations)) extra.push(other);
    return {read,extra};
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
    const view = staffOrCustomerView(store,actor);
    const out = view.data;
    if (out.ca_orders) out.ca_orders = out.ca_orders.map(warrantyFields);
    if (out.ca_customer_folders) out.ca_customer_folders = out.ca_customer_folders.map(warrantyFields);
    return view;
}

function staffOrCustomerView(store,actor) {
    const {user,section} = actor;
    const profile = pick(user,profileFields);
    const view = {profile, section, canSwitch:user.access === 'both' && !worker(user),
        combinedTasks:combinedWorker(user), data:{}};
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
                    matchesPhone(user,f) && planOf(f) && (f.accountId === user.id ||
                        orders.some(o => warrantyOrder(o) && o.status === 'Approved')))
                    .map(f => pick(f,['id','phone','insurance','warranty','name']));
                if (db.ca_areas) out.ca_areas = db.ca_areas;
            }
        }
        out.ca_orders.sort((a,b) => String(b.createdAt || b.date).localeCompare(String(a.createdAt || a.date)));
        return view;
    }
    const db = store[section];
    Object.assign(out,publishedText(pick(catalogFor(store,section) || {},publicKeys)));
    out.ca_users = store.directory.filter(u => (manager(user) || u.role !== 'customer') &&
        (visible(u,section) || (combinedWorker(user) && worker(u)))).map(u => ({
        ...pick(u,profileFields), ...(editableAccount(actor,u) ? {manageable:true} : {}),
        ...(fullAdmin(user) && fieldStaff(u) ? {serviceAccess:u.access} : {})
    }));
    if (user.role === 'hr') {
        Object.assign(out,pick(db,['ca_areas','ca_cs_chats','ca_import_ledger']));
        const team = new Set(out.ca_users.filter(worker).map(u => u.username));
        out.ca_live_locations = db.ca_live_locations.filter(l => l.id === user.username || team.has(l.id));
        out.ca_daily_collections = dailyCollections(db,out.ca_users);
        out.ca_orders = db.ca_orders.filter(o => !warrantyOrder(o)).map(operationalRow);
        out.ca_tasks = db.ca_tasks.map(operationalRow);
        out.ca_customer_folders = db.ca_customer_folders.map(f => ({
            ...operationalRow(f), ...(planOf(f)?.startMonth ? {coverageStart:planOf(f).startMonth} : {})
        }));
    } else if (admin(user)) {
        Object.assign(out,pick(db,[...listKeys,'ca_areas','ca_revenue_reset_baseline']));
    } else if (worker(user)) {
        out.ca_tasks = [];
        out.ca_orders = [];
        for (const name of combinedWorker(user) ? sections : [section]) {
            const jobs = store[name].ca_tasks.filter(t => linked(t,user));
            const orders = new Set(jobs.map(t => t.orderId).filter(Boolean));
            out.ca_tasks.push(...jobs);
            out.ca_orders.push(...store[name].ca_orders.filter(o => orders.has(o.id)));
        }
        out.ca_live_locations = db.ca_live_locations.filter(l => l.id === user.username);
    }
    return view;
}

function patchList(rows,delta,convert) {
    const map = byId(rows);
    const ids = [...delta.remove,...delta.put.map(item => item.id)];
    requireAccess(ids.length === new Set(ids).size);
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
        target.id !== actor.user.id && (target.access !== 'both' || (fullAdmin(actor.user) && fieldStaff(target))) &&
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
        // Scope is independent of job title. Never grant a second section from
        // profile metadata, a raw access field or a single-section manager.
        if (Object.hasOwn(item,'serviceAccess')) {
            requireAccess(fullAdmin(user) && fieldStaff(row) && ['ac','other','both'].includes(item.serviceAccess));
            row.access = item.serviceAccess;
        } else if (fieldStaff(row) && !old) {
            row.access = fullAdmin(user) && row.role === 'hr' ? 'both' : section;
        } else if (old?.access === 'both' && !fieldStaff(row)) {
            row.access = section;
        }
        if (old) {
            requireAccess(old.username === row.username && old.role !== 'customer');
            requireAccess(row.role !== 'customer');
            return {...old,...row};
        }
        const email = emailFor(row.username);
        requireAccess(row.username && bindings[email] && !store.directory.some(u => emailFor(u.username) === email || u.authId === bindings[email]));
        return {...row,authId:bindings[email],access:row.access || section,...(row.role === 'customer' ? {membership:[section]} : {})};
    });
    requireAccess(new Set(store.directory.map(u => u.authId).filter(Boolean)).size === store.directory.filter(u => u.authId).length);
    releaseInvalid(store[section],store.directory);
    if (fullAdmin(user)) releaseInvalid(store[section === 'ac' ? 'other' : 'ac'],store.directory);
}

export function moveWorker(store,actor,id) {
    const u = store.directory.find(p => p.id === id);
    requireAccess(fullAdmin(actor.user) && editableAccount(actor,u) && worker(u) && u.access !== 'both');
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
        requireAccess(['Product','Tech Fix Service','Warranty'].includes(item.type));
        requireAccess(!warrantyOrder(item) || db.name === 'ac');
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
            status:warrantyOrder(item) ? 'Pending' : item.type === 'Product' ? 'Pending Dispatch' : 'Inspection Requested'};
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

// Keep one current point per account. A shared account has the same point
// in both maps, even while the operator is viewing just one section.
function sharePosition(store,user,delta) {
    requireAccess(fieldStaff(user) && delta.put.length + delta.remove.length === 1);
    const point = delta.put[0];
    requireAccess((point ? point.id : delta.remove[0]) === user.username);
    if (point) {
        requireAccess(Number.isFinite(point.lat) && Math.abs(point.lat) <= 90 &&
            Number.isFinite(point.lng) && Math.abs(point.lng) <= 180);
    }
    const at = new Date().toISOString();
    for (const name of sections.filter(s => belongs(user,s))) {
        const db = store[name];
        const others = db.ca_live_locations.filter(l => l.id !== user.username);
        if (point) others.push({id:user.username,lat:point.lat,lng:point.lng,at,
            accuracy:Number.isFinite(point.accuracy) ? Math.max(0,point.accuracy) : 0});
        db.ca_live_locations = others;
    }
}

function changeWorker(db,user,key,item,old) {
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
    if (item.arabiDisposition || old?.arabiDisposition) {
        requireAccess(!item.arabiDisposition || ['arabiWithdrawn','arabiRequested'].includes(item.arabiDisposition));
        requireAccess(item.status === 'Open' && !item.assignedTo && !item.assistantTo && !item.delay && !item.acceptedBy);
    }
    requireAccess(sectionOf(item) === db.name);
    if (item.orderId && item.orderId !== old?.orderId) requireAccess(db.ca_orders.some(o => o.id === item.orderId));
    if (item.parentTaskId && item.parentTaskId !== old?.parentTaskId) requireAccess(db.ca_tasks.some(t => t.id === item.parentTaskId));
    for (const field of ['assignedTo','assistantTo']) {
        if (!item[field] || (old?.status === 'Done' && item.status === 'Done' && item[field] === old[field])) continue;
        requireAccess(directory.some(u => u.username === item[field] && belongs(u,db.name) && usable(u,field === 'assistantTo')));
    }
}

// Assignment is shared. Import ownership is server-stamped on the root job,
// inherited by handoffs, and never inferred from a filename or display name.
const importFields = ['uploadedById','uploadId','uploadName','arabiBatch','arabiRow'];
function stampImport(db,user,item,old) {
    if (!item) return;
    const parent = item.parentTaskId && db.ca_tasks.find(t => t.id === item.parentTaskId);
    if (old) requireAccess(old.source === item.source && old.parentTaskId === item.parentTaskId);
    if (parent) requireAccess(item.source === parent.source && item.orderId === parent.orderId);
    if (old || parent || !imported(item)) {
        const source = old || parent;
        for (const key of importFields) {
            if (source && Object.hasOwn(source,key)) item[key] = source[key];
            else delete item[key];
        }
    } else {
        requireAccess(manager(user) && !item.orderId && typeof item.uploadId === 'string' &&
            /^[\w-]{8,100}$/.test(item.uploadId) && typeof item.uploadName === 'string' && item.uploadName.length <= 255);
        item.uploadedById = user.id;
    }
}

function csEditContext(db,changes,user) {
    const tasks = byId(db.ca_tasks);
    const removed = new Set(changes.ca_tasks?.remove || []);
    for (const id of removed) {
        const task = tasks.get(id);
        requireAccess(imported(task) && task.uploadedById === user.id &&
            (!task.parentTaskId || removed.has(task.parentTaskId)));
    }
    for (const task of tasks.values()) {
        if (removed.has(task.parentTaskId)) requireAccess(removed.has(task.id));
    }
    const newRows = new Set((changes.ca_tasks?.put || []).filter(t => !tasks.has(t.id)).map(t => t.id));
    return {removed,newRows,tasks};
}

function csEdit(key,item,old,ctx) {
    const {removed,newRows,tasks} = ctx;
    if (key === 'ca_cs_chats') return item;
    if (key === 'ca_import_ledger') {
        if (!item) {
            requireAccess(old.taskId && removed.has(old.taskId) && old.id.startsWith('intake:'));
            return null;
        }
        requireAccess(!old);
        if (item.id.startsWith('removed-arabi:')) requireAccess(removed.has(item.id.slice('removed-arabi:'.length)));
        else requireAccess(/^(arabi|intake):/.test(item.id) && newRows.has(item.taskId));
        return pick(item,['id','taskId']);
    }
    if (key === 'ca_customer_folders') {
        // Shared folders can gain history, but only entries from the deleted
        // upload may be removed. Never let a CS write replace a warranty.
        const history = item?.history || [];
        const previous = old?.history || [];
        const live = previous.filter(h => !removed.has(h.taskId));
        if (!item) {
            requireAccess(!planOf(old) && !old.accountId && old.source !== 'account' &&
                !live.length && previous.length > 0);
            return null;
        }
        requireAccess(!Object.keys(item).some(financialField));
        const existing = new Set(live.map(h => JSON.stringify(h)));
        for (const h of history) requireAccess(existing.delete(JSON.stringify(h)) || newRows.has(h.taskId) ||
            (tasks.get(h.taskId)?.source === 'arabi' && !removed.has(h.taskId)));
        requireAccess(!existing.size);
        const fields = pick(item,['id','key','name','phone','address','areaCode','source','createdAt','history','tags']);
        if (old) {
            for (const k of ['name','phone','address','areaCode','createdAt']) if (old[k]) fields[k] = old[k];
        }
        return {...old,...fields};
    }
    if (key === 'ca_tasks' && !item && removed.has(old.id)) return null;
    requireAccess(item && !Object.keys(item).some(financialField));
    if (key === 'ca_orders') {
        requireAccess(old && !warrantyOrder(old) && old.type === item.type &&
            (item.status === old.status || ['Inspection Requested','Pending Dispatch','In Progress','On The Way'].includes(item.status)));
        return {...old,...pick(item,['areaCode','status','completedAt'])};
    }
    requireAccess(key === 'ca_tasks');
    if (!old) {
        requireAccess(imported(item) && !item.parentTaskId && item.status === 'Open' && item.orderType === 'Tech Fix Service');
        return item;
    }
    requireAccess(importFields.every(k => item[k] === old[k]) &&
        item.source === old.source && item.parentTaskId === old.parentTaskId && item.orderId === old.orderId &&
        (item.status === old.status || item.status === 'Open'));
    // Preserve the private fields omitted from the CS snapshot and the original spreadsheet data.
    const allowed = ['assignedTo','assistantTo','assignedBy','assistantBy','assignedAt','unassignedSince',
        'acceptedAt','acceptedBy','acceptedLocation','completedAt','completedDate','handedOff','handedOffTo',
        'status','delay','areaCode','arabiDisposition','repairSerials'];
    if (!old.folderId) allowed.push('folderId');
    return {...old,...pick(item,allowed)};
}

export function applyChanges(store,actor,changes,bindings={}) {
    const {section,user} = actor;
    const cs = user.role === 'hr' ? csEditContext(store[section],changes,user) : null;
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
        if (key === 'ca_live_locations') {
            sharePosition(store,user,delta);
            continue;
        }
        if (!section) requireAccess(['ca_tasks','ca_orders','ca_cs_chats'].includes(key) && !delta.remove.length);
        const split = !section || combinedWorker(user);
        if (combinedWorker(user)) requireAccess(['ca_tasks','ca_orders'].includes(key) && !delta.remove.length);
        for (const name of split ? sections : [section]) {
            const db = store[name];
            const put = !split ? delta.put : delta.put.filter(i => (key === 'ca_cs_chats' ? i.serviceSection : sectionOf(i)) === name);
            if (!put.length && !delta.remove.length) continue;
            db[key] = patchList(db[key],{put,remove:delta.remove},(item,old) => {
                if (key === 'ca_orders' || key === 'ca_customer_folders') item = warrantyFields(item);
                let next = item;
                if (!section) next = changeCustomer(store,user,key,item,old,db);
                else if (worker(user)) next = changeWorker(db,user,key,item,old);
                else if (cs) next = csEdit(key,item,old,cs);
                else requireAccess(manager(user) && (key !== 'ca_custom_jobs' || admin(user)));
                if (key === 'ca_tasks') {
                    if (next && !manager(user)) requireAccess(!next.arabiDisposition);
                    stampImport(db,user,next,old);
                    validateTask(db,store.directory,next,old);
                }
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
