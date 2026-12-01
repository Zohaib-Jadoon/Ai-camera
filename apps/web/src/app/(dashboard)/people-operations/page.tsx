'use client';

import { useState, type FormEvent } from 'react';
import Link from 'next/link';
import { isAxiosError } from 'axios';
import { useAuthStore } from '@/store/auth-store';
import { usePeopleQuery, usePeopleUpdate, type IntelligenceCamera, type AttendancePerson, type AttendanceRow, type CountRow, type JourneyRow, type RoomMovementRow } from '@/hooks/use-people-operations';
import { tryParseTimeMinutes } from '@/lib/time-utils';

const inputStyle = 'rounded border border-white/20 bg-slate-950 p-2 text-sm text-white';
const buttonStyle = 'rounded bg-blue-600 px-4 py-2 text-sm text-white disabled:opacity-50';
const panel = 'rounded-xl border border-white/10 bg-slate-900/60 p-5 space-y-4';
const clock = (minutes: number) => `${Math.floor(minutes / 60).toString().padStart(2, '0')}:${(minutes % 60).toString().padStart(2, '0')}`;
const minutes = (value: FormDataEntryValue | null) => tryParseTimeMinutes(String(value ?? '')) ?? 0;
const displayTime = (value: string | null, timezone?: string) => value ? new Date(value).toLocaleString(undefined, { timeZone: timezone }) : 'Not observed';

function SaveFeedback({ pending, error, saved }: { pending: boolean; error: unknown; saved: boolean }) {
  const message = isAxiosError(error) ? error.response?.data?.message : null;
  const detail = typeof message === 'string' ? message : Array.isArray(message) ? message.join('; ') : 'Check values and your connection, then retry.';
  return <span role="status" className={error ? 'text-red-300' : 'text-slate-300'}>{pending ? 'Saving…' : error ? `Save failed: ${detail}` : saved ? 'Saved.' : ''}</span>;
}

function CameraConfiguration({ camera, rooms }: { camera: IntelligenceCamera; rooms: { id: string; name: string }[] }) {
  const save = usePeopleUpdate();
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    save.mutate({ path: `/cameras/${camera.id}`, body: {
      face_enabled: form.has('face'), count_enabled: form.has('count'), reid_enabled: form.has('reid'),
      attendance_role: String(form.get('role')), reid_group: String(form.get('group')).trim(),
      face_det_size: Number(form.get('size')), face_min_pixels: Number(form.get('pixels')),
      face_match_threshold: Number(form.get('threshold')),
      group_id: String(form.get('room')) || null, movement_role: String(form.get('movement')),
    } });
  };
  return <form className={panel} onSubmit={submit}>
    <h3 className="font-semibold">{camera.name} <span className="text-xs text-slate-400">{camera.status}</span></h3>
    <div className="flex flex-wrap gap-5">
      <label><input type="checkbox" name="face" defaultChecked={camera.face_enabled} /> Face recognition</label>
      <label><input type="checkbox" name="count" defaultChecked={camera.count_enabled} /> Person counting</label>
      <label><input type="checkbox" name="reid" defaultChecked={camera.reid_enabled} /> Cross-camera candidates</label>
    </div>
    <div className="grid gap-4 md:grid-cols-3">
      <label className="grid gap-1">Room (camera group)<select name="room" className={inputStyle} defaultValue={camera.group_id ?? ''}><option value="">No room assigned</option>{rooms.map((room) => <option key={room.id} value={room.id}>{room.name}</option>)}</select></label>
      <label className="grid gap-1">Room tracking role<select name="movement" className={inputStyle} defaultValue={camera.movement_role}>
        <option value="OFF">Off</option><option value="INSIDE">Inside room</option><option value="ENTRY">Dedicated entry view</option><option value="EXIT">Dedicated exit view</option>
      </select></label>
      <label className="grid gap-1">Attendance role<select name="role" className={inputStyle} defaultValue={camera.attendance_role}>
        <option value="OFF">Off</option><option value="OBSERVE">Daily observation</option><option value="ENTRY">Entry camera</option><option value="EXIT">Exit camera</option>
      </select></label>
      <label className="grid gap-1">Tracking group<input name="group" className={inputStyle} defaultValue={camera.reid_group} maxLength={80} placeholder="e.g. headquarters-floor-1" /></label>
      <label className="grid gap-1">Face inference size<select name="size" className={inputStyle} defaultValue={camera.face_det_size}>
        {[320, 640, 960, 1280].map((size) => <option key={size} value={size}>{size} × {size}</option>)}
      </select></label>
      <label className="grid gap-1">Minimum face pixels<input name="pixels" type="number" min={32} max={512} required className={inputStyle} defaultValue={camera.face_min_pixels} /></label>
      <label className="grid gap-1">Identity similarity threshold<input name="threshold" type="number" step="0.01" min={0.4} max={0.95} required className={inputStyle} defaultValue={camera.face_match_threshold} /></label>
    </div>
    <p className="text-xs text-slate-400">Entry/exit roles describe this camera’s viewpoint, not a direction inferred from motion. Use dedicated entrance/exit views. Only selected cameras with the same nonempty tracking group can match. Higher inference size costs GPU time and cannot restore missing source pixels.</p>
    <button className={buttonStyle} disabled={save.isPending}>Save camera settings</button>{' '}
    <SaveFeedback pending={save.isPending} error={save.error} saved={save.isSuccess} />
  </form>;
}

function PersonConfiguration({ person }: { person: AttendancePerson }) {
  const save = usePeopleUpdate();
  return <form className={panel} onSubmit={(event) => {
    event.preventDefault(); const form = new FormData(event.currentTarget);
    save.mutate({ path: `/faces/persons/${person.id}`, body: {
      attendance_enabled: form.has('enabled'), attendance_timezone: String(form.get('timezone')),
      shift_start_minute: minutes(form.get('start')), shift_end_minute: minutes(form.get('end')),
    } });
  }}>
    <h3 className="font-semibold">{person.name} · {person._count?.faceEmbeddings ?? 0} enrollment photos</h3>
    <label className="block"><input type="checkbox" name="enabled" defaultChecked={person.attendance_enabled} /> Include this enrolled person in attendance</label>
    <div className="flex flex-wrap gap-4">
      <label className="grid gap-1">IANA timezone<input name="timezone" required className={inputStyle} defaultValue={person.attendance_timezone} placeholder="Asia/Karachi" /></label>
      <label className="grid gap-1">Shift start<input name="start" type="time" required className={inputStyle} defaultValue={clock(person.shift_start_minute)} /></label>
      <label className="grid gap-1">Shift end<input name="end" type="time" required className={inputStyle} defaultValue={clock(person.shift_end_minute)} /></label>
    </div>
    <button className={buttonStyle} disabled={save.isPending}>Save attendance enrollment</button>{' '}
    <SaveFeedback pending={save.isPending} error={save.error} saved={save.isSuccess} />
  </form>;
}

function RoomAlertConfiguration({ person, cameras }: { person: AttendancePerson; cameras: IntelligenceCamera[] }) {
  const save = usePeopleUpdate();
  return <form className={panel} onSubmit={(event) => {
    event.preventDefault(); const form = new FormData(event.currentTarget);
    save.mutate({ path: `/faces/persons/${person.id}`, body: { room_entry_alerts: form.has('entry'), room_exit_alerts: form.has('exit'),
      room_camera_ids: form.getAll('roomCamera'), room_cooldown_sec: Number(form.get('cooldown')) } });
  }}>
    <h3 className="font-semibold">Room alerts for {person.name}</h3>
    <label className="block"><input type="checkbox" name="entry" defaultChecked={person.room_entry_alerts} /> Alert when this person enters a room</label>
    <label className="block"><input type="checkbox" name="exit" defaultChecked={person.room_exit_alerts} /> Alert when this person leaves a room</label>
    <fieldset className="space-y-2"><legend className="mb-2">Watch this person on selected cameras</legend>
      {cameras.map((camera) => {
        const ready = camera.face_enabled && camera.group_id && camera.movement_role !== 'OFF';
        return <label key={camera.id} className="block text-sm"><input type="checkbox" name="roomCamera" value={camera.id} defaultChecked={person.room_camera_ids.includes(camera.id)} /> {camera.name} {!ready && <span className="text-amber-300">— configure room and face recognition first</span>}</label>;
      })}
      {!cameras.length && <p>No cameras available.</p>}
    </fieldset>
    <label className="grid gap-1 max-w-sm">Minimum seconds between room changes<input name="cooldown" type="number" min={2} max={300} required className={inputStyle} defaultValue={person.room_cooldown_sec} /></label>
    <p className="text-xs text-slate-400">Independent of attendance enrollment and general face alerts. Select all cameras covering this person’s route. First sightings infer entry; a confirmed sighting in another room infers departure from the previous room. An exit view reports an observation, not verified travel direction. Camera silence never generates an exit. Saving resets the room baseline.</p>
    <button className={buttonStyle} disabled={save.isPending}>Save room alerts for {person.name}</button>{' '}<SaveFeedback pending={save.isPending} error={save.error} saved={save.isSuccess} />
  </form>;
}

function ReviewAttendance({ row }: { row: AttendanceRow }) {
  const save = usePeopleUpdate();
  const [note, setNote] = useState('');
  return <div className="space-y-2 min-w-64">
    <span className="text-xs">{row.review_status}</span>
    {row.review_note && <p className="text-xs text-slate-400">{row.review_note}</p>}
    <input aria-label={`Review note for ${row.person.name}`} placeholder="Reviewer note required" maxLength={1000} className={inputStyle} value={note} onChange={(e) => setNote(e.target.value)} />
    <div className="flex gap-2">{['CONFIRMED', 'DISMISSED'].map((status) => <button key={status} className={buttonStyle} disabled={!note.trim() || save.isPending} onClick={() => save.mutate({ path: `/people-operations/attendance/${row.id}/review`, body: { revision: row.revision, status, note } })}>{status === 'CONFIRMED' ? 'Confirm' : 'Dismiss'}</button>)}</div>
    {save.isError && <p role="alert" className="text-xs text-red-300">Review failed or the record changed. Refresh before reviewing again.</p>}
  </div>;
}

function exportCsv(rows: AttendanceRow[]) {
  const cell = (value: unknown) => {
    const text = String(value ?? '');
    return `"${(/^[=+@\-\t\r]/.test(text) ? "'" + text : text).replaceAll('"', '""')}"`;
  };
  const values = [['Person', 'Day', 'Mode', 'Timezone', 'First seen', 'Last seen', 'Entry', 'Exit', 'Review', 'Note'],
    ...rows.map((r) => [r.person.name, r.day, r.mode, r.timezone, r.first_seen, r.last_seen, r.entry_at, r.exit_at, r.review_status, r.review_note])];
  const url = URL.createObjectURL(new Blob([values.map((row) => row.map(cell).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' }));
  const anchor = document.createElement('a'); anchor.href = url; anchor.download = 'attendance-observations.csv'; anchor.click(); URL.revokeObjectURL(url);
}

export default function PeopleOperationsPage() {
  const user = useAuthStore((state) => state.user);
  const allowed = user?.role === 'ADMIN' || user?.role === 'SECURITY_OPERATOR';
  const [tab, setTab] = useState('Attendance');
  const [day, setDay] = useState('');
  const [mode, setMode] = useState('DAILY');
  const [cameraId, setCameraId] = useState('');
  const [personId, setPersonId] = useState('');
  const [movementPersonId, setMovementPersonId] = useState('');
  const cameras = usePeopleQuery<IntelligenceCamera[]>('/cameras', allowed);
  const persons = usePeopleQuery<AttendancePerson[]>('/faces/persons', allowed);
  const rooms = usePeopleQuery<{ id: string; name: string }[]>('/camera-groups', allowed);
  const movements = usePeopleQuery<RoomMovementRow[]>(`/people-operations/room-movements${movementPersonId ? `?person_id=${encodeURIComponent(movementPersonId)}` : ''}`, allowed && tab === 'Room alerts', 5000);
  const attendance = usePeopleQuery<AttendanceRow[]>(`/people-operations/attendance?day=${encodeURIComponent(day)}&mode=${mode}`, allowed && !!day && tab === 'Attendance', 15000);
  const counts = usePeopleQuery<CountRow[]>('/people-operations/counts', allowed && tab === 'Person counts', 5000);
  const journeys = usePeopleQuery<JourneyRow[]>('/people-operations/journeys', allowed && tab === 'Camera journeys', 10000);
  const health = usePeopleQuery<{ engines: { id: string; personReid?: string }[] }>('/system/ai-status', allowed && tab === 'Camera journeys', 15000);
  const selectedCamera = cameras.data?.find((c) => c.id === cameraId);
  const selectedPerson = persons.data?.find((p) => p.id === personId);
  if (!allowed) return <p className="p-6">Attendance and people operations require an administrator or security operator account.</p>;
  return <div className="p-6 space-y-6 text-slate-100">
    <header><h1 className="text-2xl font-bold">Attendance Tracking</h1><p className="text-slate-400 mt-2">Reviewable attendance, person counts, room movement alerts, and cross-camera appearance candidates.</p></header>
    <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-4 text-sm text-amber-100">AI sightings are not proof of attendance or identity. Human review is required; no automatic absence, payroll, disciplinary or access-control decisions. Obtain appropriate enrollment consent and provide a non-biometric alternative.</div>
    <nav className="flex flex-wrap gap-2" aria-label="People operations sections">{['Attendance', 'Person counts', 'Room alerts', 'Camera journeys', 'Configuration'].map((name) => <button key={name} onClick={() => setTab(name)} className={`${buttonStyle} ${tab === name ? '' : 'bg-slate-800'}`} aria-pressed={tab === name}>{name}</button>)}</nav>
    {(cameras.isError || persons.isError || rooms.isError) && <p role="alert" className="text-red-300">Could not load configuration. Check backend availability and database migrations.</p>}
    {tab === 'Room alerts' && <section className={panel}>
      <h2 className="text-lg font-semibold">Person room movements</h2>
      <p className="text-sm text-slate-400">Latest 200 observations, retained for 30 days. Movement is inferred from confirmed face sightings, not proof of direction or continuous presence. Configure rooms and choose individual people below; alerts are off by default.</p>
      <label className="grid gap-1">Filter room movements by person<select className={inputStyle} value={movementPersonId} onChange={(event) => setMovementPersonId(event.target.value)}><option value="">All selected people</option>{persons.data?.map((person) => <option key={person.id} value={person.id}>{person.name}</option>)}</select></label>
      <button className={buttonStyle} onClick={() => setTab('Configuration')}>Configure people and room alerts</button>
      {movements.isLoading ? <p>Loading room movements…</p> : movements.isError ? <p role="alert">Room movements unavailable.</p> : !movements.data?.length ? <p>No room movements recorded for this selection.</p> : <ul className="space-y-4">{movements.data.map((row) => <li key={row.id} className="border-b border-white/10 pb-3"><p>{row.message}</p><p className="text-xs text-slate-400">{displayTime(row.timestamp)} · Evidence camera: {row.camera_name} · {row.evidence.replaceAll('_', ' ').toLowerCase()}</p>{row.alert_id ? <Link href="/alerts" className="text-sm text-blue-300 underline">Review saved alert</Link> : <p className="text-xs text-slate-400">Recorded only — this alert direction is disabled for this person.</p>}</li>)}</ul>}
    </section>}
    {tab === 'Attendance' && <section className={panel}>
      <div className="flex flex-wrap gap-3 items-end"><label className="grid gap-1">Local attendance date<input type="date" className={inputStyle} value={day} onChange={(e) => setDay(e.target.value)} /></label>
        <label className="grid gap-1">Register<select className={inputStyle} value={mode} onChange={(e) => setMode(e.target.value)}><option value="DAILY">Daily first / last seen</option><option value="SHIFT">Entry / exit shift</option></select></label>
        <button className={buttonStyle} disabled={!attendance.data?.length} onClick={() => exportCsv(attendance.data ?? [])}>Export CSV with review status</button>
      </div>
      <p className="text-sm text-slate-400">Dates follow each participant’s timezone. Overnight shifts are grouped by their start date. Entry/exit are observed endpoints, not verified hours worked. Missing sightings never automatically mark someone absent.</p>
      {!day ? <p>Select a date to load attendance.</p> : attendance.isLoading ? <p>Loading attendance…</p> : attendance.isError ? <p role="alert">Attendance unavailable. Check backend connectivity.</p> : !attendance.data?.length ? <p>No confirmed face observations for this date. Configure cameras and enroll participants first.</p> : <div className="overflow-x-auto"><table className="w-full text-sm text-left"><thead><tr>{['Person / timezone', 'First / last seen', 'Entry / exit', 'Evidence', 'Human review'].map((title) => <th key={title} className="p-3">{title}</th>)}</tr></thead><tbody>{attendance.data.map((row) => <tr key={row.id} className="border-t border-white/10">
        <td className="p-3">{row.person.name}<p className="text-xs text-slate-400">{row.timezone}</p>{mode === 'SHIFT' && <p>{clock(row.shift_start_minute)}–{clock(row.shift_end_minute)}</p>}</td>
        <td className="p-3">{displayTime(row.first_seen, row.timezone)}<br />{displayTime(row.last_seen, row.timezone)}</td>
        <td className="p-3">{displayTime(row.entry_at, row.timezone)}<br />{displayTime(row.exit_at, row.timezone)}{row.entry_at && row.exit_at && row.exit_at <= row.entry_at && <p className="text-amber-300">Check entry/exit order</p>}</td>
        <td className="p-3">{row.observations} observations<br /><Link className="text-blue-300 underline" href="/faces">Review face events</Link></td>
        <td className="p-3"><ReviewAttendance row={row} /></td>
      </tr>)}</tbody></table></div>}
    </section>}
    {tab === 'Person counts' && <section className={panel}><h2 className="text-lg font-semibold">Current people visible per camera</h2><p className="text-sm text-slate-400">Not a unique site total: overlapping views can count the same person twice. Counts exclude privacy-masked areas. Samples older than 30 seconds are stale.</p>
      {counts.isLoading ? <p>Loading counts…</p> : counts.isError ? <p role="alert">Counts unavailable.</p> : !counts.data?.length ? <p>No counting cameras configured.</p> : <div className="grid gap-4 md:grid-cols-3">{counts.data.map((row) => <article key={row.id} className={panel}><h3>{row.name}</h3><p className="text-3xl font-bold">{row.stale ? '—' : row.sample?.count}</p><p className="text-xs text-slate-400">{row.stale ? 'Offline / stale — count unknown' : 'People currently visible'}<br />Last sample: {displayTime(row.sample?.timestamp ?? null)}</p></article>)}</div>}
    </section>}
    {tab === 'Camera journeys' && <section className={panel}><h2 className="text-lg font-semibold">Cross-camera candidate history</h2><p className="text-sm text-slate-400">Pseudonymous appearance matches, not named identities. Requires a configured, licensed person-ReID ONNX model and selected cameras in the same tracking group. History retained for seven days.</p>
      <p className="text-sm text-amber-200">ReID engine: {health.isError ? 'status unavailable' : health.data?.engines.length ? health.data.engines.map((engine) => engine.personReid ?? 'UNKNOWN').join(', ') : 'offline / waiting for status'}</p>
      {journeys.isLoading ? <p>Loading journeys…</p> : journeys.isError ? <p role="alert">Journey history unavailable.</p> : !journeys.data?.length ? <p>No candidate handoffs recorded. Model or camera configuration may be needed.</p> : <ul className="space-y-3">{journeys.data.map((row) => <li key={row.id} className="border-b border-white/10 pb-3"><p>{row.previous_camera_name} → {row.camera_name} · candidate similarity {row.similarity.toFixed(3)}</p><p className="text-xs text-slate-400">Journey {row.global_id} · {displayTime(row.timestamp)} · {row.model}</p></li>)}</ul>}
    </section>}
    {tab === 'Configuration' && <section className="space-y-5">
      <p>Choose which cameras participate and enroll people explicitly. <Link className="text-blue-300 underline" href="/faces">Manage face photos</Link> · <Link className="text-blue-300 underline" href="/cameras">Manage camera streams</Link></p>
      <label className="grid gap-1">Configure camera<select className={inputStyle} value={cameraId} onChange={(e) => setCameraId(e.target.value)}><option value="">Select a camera</option>{cameras.data?.map((camera) => <option key={camera.id} value={camera.id}>{camera.name}</option>)}</select></label>
      <p className="text-sm text-slate-400">Use one camera group per physical room; cameras in the same room share a group. <Link className="text-blue-300 underline" href="/camera-groups">Create / manage rooms</Link></p>
      {selectedCamera && rooms.data && <CameraConfiguration key={selectedCamera.id} camera={selectedCamera} rooms={rooms.data} />}
      <label className="grid gap-1">Configure participant<select className={inputStyle} value={personId} onChange={(e) => setPersonId(e.target.value)}><option value="">Select an enrolled person</option>{persons.data?.map((person) => <option key={person.id} value={person.id}>{person.name}</option>)}</select></label>
      {selectedPerson && <PersonConfiguration key={`attendance:${selectedPerson.id}`} person={selectedPerson} />}
      {selectedPerson && cameras.data && <RoomAlertConfiguration key={`room-alerts:${selectedPerson.id}`} person={selectedPerson} cameras={cameras.data} />}
      <p className="text-sm text-slate-400">Use clear enrollment photos from multiple angles. Smaller faces and crowded, dark or backlit scenes need camera-specific validation. These checks are not anti-spoofing or liveness detection.</p>
    </section>}
  </div>;
}
