/**
 * config.js — CONEXIÓN A LA BASE DE DATOS COMPARTIDA (Supabase)
 * ----------------------------------------------------------------------------
 * Con estos dos valores la app guarda todo en Supabase y todos los
 * dispositivos ven la misma historia. Si se dejan vacíos, la app usa el
 * servidor local (node server.mjs) o, sin servidor, el modo "solo este navegador".
 *
 * La clave es la "publishable / anon key": es pública por diseño (va en el
 * navegador). Los permisos los controlan las políticas RLS de la tabla "ops".
 */
export const SUPABASE_URL = 'https://cqvwdsgfatthyqxvkbii.supabase.co';
export const SUPABASE_KEY = 'sb_publishable_KQWX9CKFhfoqAMaLEhPXaA_xXoVpSKB';
