create or replace function ortho_logbook.has_forbidden_sync_field(p_value jsonb,p_depth integer default 0)
returns boolean language plpgsql immutable set search_path='' as $$
declare v_key text; v_item jsonb; v_text text; v_normalized text;
begin
 if p_depth>8 then return true; end if;
 if jsonb_typeof(p_value)='object' then
  for v_key,v_item in select key,value from jsonb_each(p_value) loop
   v_normalized := regexp_replace(lower(v_key),'[^a-z0-9]','','g');
   if v_normalized = any(array[
    'photouri','photosjson','mediauri','billimage','attachmentsjson','billfilesjson',
    'password','passwordhash','passphrase','recoverycode','token','accesstoken',
    'refreshtoken','apikey','clientid','clientsecret','secret','credential',
    'credentials','authorization','privatekey','encryptionkey','signingkey',
    'filepath','localuri','imagepath','imageuri','documenturi','attachmenturi','pdfuri','fileuri'
   ]) or v_normalized like '%password' or v_normalized like '%pass'
      or v_normalized like '%passwd' or v_normalized like '%pwd'
      or v_normalized like '%token' or v_normalized like '%secret'
      or v_normalized like '%apikey' or v_normalized like '%clientid'
      or v_normalized like '%clientsecret' or v_normalized like '%privatekey'
      or v_normalized like '%credentials' or v_normalized like '%authorization'
      or v_normalized like '%encryptionkey' or v_normalized like '%signingkey'
      or v_normalized like '%filepath' or v_normalized like '%localuri'
      or v_normalized like '%imagepath' or v_normalized like '%imageuri'
      or v_normalized like '%fileuri' then
    return true;
   end if;
   if jsonb_typeof(v_item)='string' then
    v_text := v_item #>> '{}';
    if v_key='value_json' and v_text ~* '(password|pass|token|secret|api[_-]?key|client[_-]?id|oauth|private[_-]?key)' then
     return true;
    end if;
    if left(ltrim(v_text),1) in ('{','[') then
     begin
      if ortho_logbook.has_forbidden_sync_field(v_text::jsonb,p_depth+1) then return true; end if;
     exception when others then null;
     end;
    end if;
   elsif jsonb_typeof(v_item) in ('object','array') and ortho_logbook.has_forbidden_sync_field(v_item,p_depth+1) then
    return true;
   end if;
  end loop;
 elsif jsonb_typeof(p_value)='array' then
  for v_item in select value from jsonb_array_elements(p_value) loop
   if ortho_logbook.has_forbidden_sync_field(v_item,p_depth+1) then return true; end if;
  end loop;
 end if;
 return false;
end; $$;
revoke all on function ortho_logbook.has_forbidden_sync_field(jsonb,integer) from public,anon,authenticated;
