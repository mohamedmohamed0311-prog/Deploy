import { createClient } from 'npm:@supabase/supabase-js@2.57.4';
import { actorFor, applyChanges, editableAccount, emailFor, moderateReview, moveWorker, project, registerCustomer, requireAccess, reviewFeed, serviceKeys, storefront } from './access.mjs';

const api = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { persistSession:false, autoRefreshToken:false }
});
const headers = {
    'Access-Control-Allow-Origin':'*',
    'Access-Control-Allow-Headers':'authorization, x-client-info, apikey, content-type',
    'Cache-Control':'no-store'
};
const reply = (body:unknown, status=200) => Response.json(body,{status,headers});
const table = () => api.from('ca_service_store');
type Row = Record<string,any>;
async function checked(request:PromiseLike<{data:any,error:any}>) {
    const {data,error} = await request;
    if (error) throw new Error('database');
    return data;
}
async function bind(users:Row[]) {
    return await checked(api.rpc('ca_bind_accounts',{emails:users.map(u => emailFor(u.username))}));
}
async function commit(expected:Row,changes:Row) {
    return await checked(api.rpc('ca_commit',{expected,changes}));
}

async function reviews(actor:ReturnType<typeof actorFor> | null = null) {
    // Avoid retrieving catalog images, private tasks, or the staff directory.
    const rows = await checked(table().select('key,value->ca_orders,value->ca_about_videos')
        .in('key',['ac','other','site','other_site']));
    return reply(reviewFeed(Object.fromEntries(rows.map((r:Row) => [r.key,r])),actor));
}

async function backup(db:Row,users:Row[],ids:string[]) {
    const names = new Map(users.map(u => [u.username,u]));
    const tasks = new Map<string,Row>();
    for (const task of db.ca_tasks) if (!tasks.has(task.orderId)) tasks.set(task.orderId,task);
    const wanted = new Set(ids);
    const rows = db.ca_orders.filter((o:Row) => wanted.has(o.id)).map((o:Row) => {
        const u = names.get(o.username);
        return {id:o.id,order_ref:o.id,service_section:db.name,status:o.status || 'Pending',date:o.date || '',
            type:o.type || 'Product',username:o.username || '',customer_name:u?.name || o.username,
            customer_phone:u?.contactPhone || u?.whatsapp || '',item_title:o.itemTitle || '',amount:o.amount || 0,
            gateway:o.gateway || '',location:o.location || '',customer_address:o.customerAddress || '',
            assigned_tech:tasks.get(o.id)?.assignedTo || '',notes:o.notes || '',rating:o.customerFeedback?.rating ?? null,
            feedback:o.customerFeedback?.message || o.customerFeedback?.text || null,updated_at:new Date().toISOString()};
    });
    if (!rows.length) return;
    const {error} = await api.from('orders_and_services').upsert(rows,{onConflict:'id'});
    if (error) console.warn('Order backup unavailable',error.code);
}

// Only the server reads the directory. A request can never select another
// identity, provide a role, or fetch the original site-wide arrays.
Deno.serve(async req => {
    if (req.method === 'OPTIONS') return new Response('ok',{headers});
    try {
        const body = await req.json();
        if (body.action === 'reviews' && body.section == null) return await reviews();
        const token = req.headers.get('authorization')?.replace(/^Bearer /i,'');
        const guest = body.action === 'public';
        const auth = !guest && token ? (await api.auth.getUser(token)).data.user : null;
        if (!guest && !auth) return reply({error:'signed_out'},401);
        for (let attempt=0; attempt<4; attempt++) {
            const heads = await checked(table().select('key,version'));
            const versions = Object.fromEntries(heads.map((r:Row) => [r.key,r.version]));
            if (!versions.directory) throw new Error('unavailable');
            if (guest) {
                const rows = await checked(table().select('key,value').in('key',['site','other_site']));
                const store = Object.fromEntries(rows.map((r:Row) => [r.key,r.value]));
                const areas = await checked(table().select('key,value->ca_areas').in('key',['ac','other']));
                const bySection = Object.fromEntries(areas.map((r:Row) => [r.key,r.ca_areas]));
                return reply({data:{...storefront(store),ca_areas:bySection.ac,ca_booking_areas:bySection.other}});
            }
            const directory:Row[] = (await checked(table().select('value').eq('key','directory').single())).value;
            if (!directory.some(u => u.authId === auth!.id)) {
                registerCustomer(directory,auth);
                await commit({directory:versions.directory},{directory});
                continue;
            }
            const actor = actorFor(directory,auth,body.section);
            if (body.action === 'reviews') return await reviews(actor);
            if (body.action === 'moderate') {
                const {source,kind,id} = body;
                requireAccess(source === 'ac' || source === 'other');
                const key = kind === 'video' ? (source === 'ac' ? 'site' : 'other_site') : source;
                const row = await checked(table().select('value,version').eq('key',key).single());
                moderateReview(row.value,actor,source,kind,id);
                if (!await commit({directory:versions.directory,[key]:row.version},{[key]:row.value})) continue;
                return reply({ok:true});
            }
            if (body.action === 'password') requireAccess(typeof body.password === 'string');
            const {read,extra} = serviceKeys(actor,body.action === 'write' ? body.changes : null);
            const keys = [...read,...extra];
            const expected = Object.fromEntries(['directory',...keys].map(k => [k,versions[k]]));
            // Cross-section cleanup is committed under both version checks.
            // Exclude those extra writes from a single-section reader's revision.
            const rev = () => ['v5',actor.user.id,actor.section,expected.directory,...read.map(k => expected[k])].join('/');
            if (body.action === 'read' && body.revision === rev()) return reply({unchanged:true});
            const rows = await checked(table().select('key,value,version').in('key',keys));
            if (rows.length !== keys.length || rows.some((r:Row) => r.version !== expected[r.key])) continue;
            const store:Row = {directory,...Object.fromEntries(rows.map((r:Row) => [r.key,r.value]))};
            const snapshot = () => {
                const view:Row = project(store,actor);
                const catalogs = keys.filter(k => k === 'site' || k === 'other_site');
                const siteVersion = catalogs.map(k => k+'-'+expected[k]).join('/');
                if (siteVersion === body.siteVersion) {
                    for (const catalog of catalogs) for (const key of Object.keys(store[catalog])) delete view.data[key];
                    view.reuseSite = true;
                }
                return {...view,revision:rev(),siteVersion};
            };
            if (body.action === 'read') return reply(snapshot());
            if (body.action === 'password') {
                const target = directory.find(u => u.id === body.id);
                requireAccess(target?.authId && target.role !== 'customer' && editableAccount(actor,target) &&
                    /^[A-Za-z0-9_]{6,}$/.test(body.password));
                await checked(api.auth.admin.updateUserById(target!.authId,{password:body.password}));
                return reply({ok:true});
            }
            requireAccess(['write','move'].includes(body.action));
            if (body.revision !== rev()) return reply({...snapshot(),conflict:true});
            const before = Object.fromEntries(Object.entries(store).map(([k,v]) => [k,JSON.stringify(v)]));
            if (body.action === 'move') moveWorker(store,actor,body.id);
            else {
                const added = (body.changes.ca_users?.put || []).filter((u:Row) => !directory.some(p => p.id === u.id));
                const bindings = added.length ? await bind(added) : {};
                applyChanges(store,actor,body.changes,bindings);
            }
            const changes = Object.fromEntries(Object.entries(store).filter(([k,v]) => before[k] !== JSON.stringify(v)));
            if (!await commit(expected,changes)) continue;
            for (const k of Object.keys(changes)) expected[k]++;
            const orderIds = [...(body.changes?.ca_orders?.put || []).map((o:Row) => o.id),
                ...(body.changes?.ca_tasks?.put || []).map((t:Row) => t.orderId).filter(Boolean)];
            if (orderIds.length && (changes.ac || changes.other)) {
                for (const key of keys) if (changes[key]?.ca_orders) await backup(store[key],directory,orderIds).catch(() => console.warn('Backup failed'));
            }
            return reply(snapshot());
        }
        return reply({error:'busy'},409);
    } catch (err) {
        return err instanceof Error && err.message === 'denied' ? reply({error:'forbidden'},403) : reply({error:'unavailable'},503);
    }
});
