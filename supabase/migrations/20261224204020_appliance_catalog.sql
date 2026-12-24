-- Preserve the existing catalog and its public links. The new catalog is
-- versioned independently from both the AC catalog and operational records.
insert into public.ca_service_store (key, value)
select 'other_site', jsonb_build_object(
  'ca_products','[]'::jsonb, 'ca_services','[]'::jsonb,
  'ca_about_videos','[]'::jsonb, 'ca_policies','{}'::jsonb,
  'ca_contact',coalesce(value->'ca_contact', '{}'::jsonb)
) from public.ca_service_store where key='site'
on conflict (key) do nothing;

-- Only catalog uploads in the new folders. Job files keep their own policies.
create policy ca_appliance_catalog_upload on storage.objects for insert to authenticated
  with check (bucket_id='site-media' and split_part(name,'/',1) in ('uploads','videos')
    and split_part(name,'/',2)='other' and ca_private.permits('other',true));
