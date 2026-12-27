const errors = {
  delivery_unknown: '微信发送结果不确定，请先核对是否已收到，确认后可丢弃此条释放队列。',
  result_unknown: '任务结果暂不可核对，请在 Botmux 会话中检查，避免重复执行。',
  sender_removed: '该用户已移出访问名单。',
  weixin_login_expired: '微信登录已过期，请重新扫码。',
};
export default function WeixinDashboard({ api }) {
  const R = api.react, h = R.createElement;
  const [data, setData] = R.useState(null), [form, setForm] = R.useState(null), [token, setToken] = R.useState('');
  const [code, setCode] = R.useState(''), [busy, setBusy] = R.useState(false), [error, setError] = R.useState('');
  const [bots, setBots] = R.useState([]);
  const refresh = async () => { const result = await api.getSettings(); setData(result); setForm(previous => previous ?? { ...result.config, allowFrom: result.config.allowFrom.join('\n') }); };
  R.useEffect(() => {
    let disposed = false;
    const load = async () => { try { const result = await api.getSettings(); if (!disposed) { setData(result); setForm(previous => previous ?? { ...result.config, allowFrom: result.config.allowFrom.join('\n') }); } } catch { if (!disposed) setError('无法读取插件状态。'); } };
    load(); api.listBots().then(result => { if (!disposed) setBots(Array.isArray(result) ? result : result.bots ?? []); }).catch(() => {});
    const timer = setInterval(load, 3000);
    return () => { disposed = true; clearInterval(timer); };
  }, []);
  const act = async fn => { setBusy(true); setError(''); try { const result = await fn(); if (result?.ok === false) throw Error(result.error); await refresh(); } catch (e) { setError(e.message === 'invalid_api_url' ? 'API 地址需要是本机 HTTP 地址或 HTTPS 地址，不可包含 token 或路径。' : '操作失败，请检查配置和服务状态。'); } finally { setBusy(false); } };
  const field = (name, label, type = 'text') => h('label', { style: { display: 'block', margin: '12px 0' } }, label, h('input', { type, value: form?.[name] ?? '', onChange: e => setForm({ ...form, [name]: e.target.value }), style: { display: 'block', width: '100%', padding: 8, border: '1px solid #8885', borderRadius: 6 } }));
  const button = (text, fn, disabled = false) => h('button', { disabled: busy || disabled, onClick: () => act(fn), style: { padding: '8px 12px', marginRight: 8, marginBottom: 8, cursor: 'pointer', border: '1px solid #8885', borderRadius: 6 } }, text);
  if (!data || !form) return h('p', null, error || '正在读取微信桥接状态…');
  const s = data.status, login = s.login;
  const labels = { service_stopped: '服务未启动', logged_out: '未登录微信', login_expired: '登录已过期', awaiting_config: '等待选择 Bot', connecting: '正在连接', reconnecting: '正在重连', connected: '已连接' };
  return h('div', { style: { maxWidth: 900, margin: '0 auto', padding: 24 } },
    h('h2', null, '个人微信'), h('p', null, `状态：${labels[s.connection] ?? s.connection}`),
    h('p', null, '本机 Bot 可通过共享文件目录收发私聊图片（PNG、JPEG，每张最多 10 MiB）。远程连接仅支持文字。扫码用户自动获得访问权，其他用户需要加入下方访问名单。'),
    error && h('p', { role: 'alert', style: { color: '#d33' } }, error),
    h('div', null, button('启动服务', () => api.startService(), s.connection !== 'service_stopped'), button('重启服务', () => api.restartService()), button('停止服务', () => api.stopService())),
    h('section', { style: { borderTop: '1px solid #8884', marginTop: 16 } }, h('h3', null, '连接配置'),
      field('apiUrl', 'Botmux API 地址'),
      h('label', null, '目标 Bot', h('select', { value: form.botId, onChange: e => setForm({ ...form, botId: e.target.value }), style: { display: 'block', padding: 8, width: '100%' } },
        h('option', { value: '' }, '选择一个 Bot'),
        ...bots.map(bot => h('option', { key: bot.larkAppId ?? bot.id, value: bot.larkAppId ?? bot.id }, `${bot.name ?? bot.larkAppId ?? bot.id} (${bot.larkAppId ?? bot.id})`)),
        form.botId && !bots.some(bot => (bot.larkAppId ?? bot.id) === form.botId) && h('option', { value: form.botId }, form.botId))),
      field('botId', '目标 Bot ID（远程 API 可手动指定）'),
      h('label', { style: { display: 'block', margin: '12px 0' } }, '其他允许访问的微信用户 ID（每行一个）', h('textarea', { value: form.allowFrom, onChange: e => setForm({ ...form, allowFrom: e.target.value }), rows: 3, style: { display: 'block', padding: 8, width: '100%' } })),
      h('label', { style: { display: 'block', margin: '12px 0' } }, `API Token（${data.hasApiToken ? '已配置；留空保留' : '本机默认控制台自动读取，无需填写'}）`, h('input', { type: 'password', autoComplete: 'new-password', value: token, onChange: e => setToken(e.target.value), style: { display: 'block', width: '100%', padding: 8 } })),
      button('保存配置', async () => { const result = await api.saveSettings({ action: 'config', config: { ...form, allowFrom: form.allowFrom.split(/[\n,]/).map(v => v.trim()).filter(Boolean) }, ...(token ? { token } : {}) }); if (result?.ok !== false) setToken(''); return result; })),
    h('section', { style: { borderTop: '1px solid #8884', marginTop: 16 } }, h('h3', null, '微信登录'),
      s.account && h('p', null, `账号：${s.account.id}；扫码用户：${s.account.owner}`),
      button('生成登录二维码', () => api.saveSettings({ action: 'login' }), s.connection === 'service_stopped' || (s.account && s.connection !== 'login_expired')),
      s.account && button('退出并清除微信会话', () => api.saveSettings({ action: 'logout' })),
      login && h('p', null, ({ wait: '请用手机微信扫描二维码', scaned: '已扫码，请在微信确认', need_verifycode: '请输入手机微信显示的数字', confirmed: '登录成功', expired: '二维码已过期，请重新生成', error: '登录失败，请重新生成二维码', verify_code_blocked: '验证失败次数过多，请稍后重试' })[login.status] ?? login.status),
      login?.qrImage && h('img', { src: login.qrImage, alt: '微信登录二维码', width: 256, height: 256 }),
      login?.status === 'need_verifycode' && h('div', null, h('input', { inputMode: 'numeric', autoComplete: 'off', value: code, onChange: e => setCode(e.target.value), placeholder: '手机显示的数字' }), button('提交数字', async () => { const result = await api.saveSettings({ action: 'verify', code }); setCode(''); return result; }))),
    s.counters && h('section', { style: { borderTop: '1px solid #8884', marginTop: 16 } }, h('h3', null, '消息运行情况'),
      h('p', null, `收到 ${s.counters.received} · 回复 ${s.counters.sent} · 去重 ${s.counters.deduplicated} · 拒绝 ${s.counters.denied} · 待处理 ${s.pending} · 待核对 ${s.blocked}`),
      s.lastError && h('p', { style: { color: '#d33' } }, errors[s.lastError] ?? `连接错误：${s.lastError}`),
      h('p', null, s.lastPollAt ? `最近成功连接：${new Date(s.lastPollAt).toLocaleString()}` : '尚未收到微信连接响应。'),
      ...(s.jobs ?? []).map(job => h('div', { key: job.id, style: { padding: 12, border: '1px solid #8884', marginBottom: 8, borderRadius: 6 } },
        h('div', null, `${job.peerId} · ${job.status}`), job.error && h('p', null, errors[job.error] ?? job.error),
        job.sessionId && h('code', null, `Botmux 会话：${job.sessionId}`),
        job.status === 'blocked' && h('div', null, button('已核对，丢弃此条', () => api.saveSettings({ action: 'discard', id: job.id })))))));
}
