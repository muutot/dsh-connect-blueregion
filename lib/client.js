// client.js - DSH web settings page for dsh-connect-blueregion (zero build).
window.__ModuleLoader__.load({
  id: '@muutot/dsh-connect-blueregion',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    const React = require('react')
    const h = React.createElement
    const BASE = '/blueregion'
    const BRU_CSS = ''
    const SECTION_ID = 'blueregion'
    const NAV_LABEL = '蓝区'
    const NAV_ATTR = 'data-dsh-blueregion-nav'
    const MASK = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none" stroke="#000" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="M8 14s5-4.6 5-8a5 5 0 1 0-10 0c0 3.4 5 8 5 8Z"/><circle cx="8" cy="6" r="1.6"/></svg>')

    async function api(path, init) {
      const options = Object.assign({ headers: { "Content-Type": "application/json" } }, init || {})
      const resp = await fetch(BASE + path, options)
      const text = await resp.text()
      let body = null
      try { body = text ? JSON.parse(text) : null } catch { body = null }
      if (!resp.ok) throw new Error((body && body.error) || ("HTTP " + resp.status))
      return body
    }

    const card = {
      margin: '8px 0 16px', padding: '14px 16px',
      border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.2))',
      borderRadius: '10px', background: 'var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.05))',
    }
    const titleStyle = { fontSize: '13px', fontWeight: '600', marginBottom: '2px' }
    const subStyle = { fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-secondary, #999)', marginBottom: '12px' }
    const muted = { color: 'var(--dsw-alias-label-secondary, #999)', fontSize: '12px' }
    const btn = {
      appearance: 'none', border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.35))',
      background: 'var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.08))',
      color: 'var(--dsw-alias-label-primary, #fff)', borderRadius: '6px',
      padding: '4px 10px', fontSize: '12px', cursor: 'pointer',
    }
    const inputStyle = {
      appearance: 'none', border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.35))',
      background: 'var(--dsw-alias-bg-layer-1, transparent)',
      color: 'var(--dsw-alias-label-primary, #fff)', borderRadius: '6px',
      padding: '6px 9px', fontSize: '12px', minWidth: 0,
    }
    const rowStyle = { display: 'flex', alignItems: 'center', gap: '8px', padding: '7px 0', borderTop: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.14))' }
    const errStyle = { color: 'var(--dsw-alias-state-error-primary, #e5484d)', fontSize: '12px', margin: '6px 0' }

    function abbrev(n) {
      const v = Number(n) || 0
      if (Math.abs(v) >= 1e8) return (v / 1e8).toFixed(1) + '亿'
      if (Math.abs(v) >= 1e4) return (v / 1e4).toFixed(1) + '万'
      if (Math.abs(v) >= 1e3) return (v / 1e3).toFixed(1) + 'K'
      return String(Math.round(v))
    }

    function Card(props) {
      return h('section', { style: card },
        h('div', { style: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '8px' } },
          h('div', { style: titleStyle }, props.title),
          props.right || null
        ),
        props.subtitle ? h('div', { style: subStyle }, props.subtitle) : null,
        props.children
      )
    }

    function PoolRow(props) {
      const a = props.a
      const saved = a.limits || {}
      const [daily, setDaily] = React.useState(saved.daily ? String(saved.daily) : '')
      const [weekly, setWeekly] = React.useState(saved.weekly ? String(saved.weekly) : '')
      const [monthly, setMonthly] = React.useState(saved.monthly ? String(saved.monthly) : '')
      const state = a.quotaMs > 0 ? "限额(" + a.quotaWindow + ")" : a.coolingMs > 0 ? "冷却 " + Math.ceil(a.coolingMs / 1000) + "s" : (a.enabled === false ? "已停用" : "就绪")
      const save = () => props.onLimits(a.id, { daily: Number(daily) || 0, weekly: Number(weekly) || 0, monthly: Number(monthly) || 0 })
      return h('div', null,
        h('div', { style: rowStyle },
          h('span', { style: { flex: '1 1 auto', fontFamily: 'monospace', fontSize: '12px' } }, a.key),
          h('span', { style: muted }, a.label || a.source),
          h('span', { style: Object.assign({}, muted, { color: a.quotaMs > 0 ? 'var(--dsw-alias-state-warning-primary, #f5a623)' : 'var(--dsw-alias-state-success-primary, #30a46c)' }) }, state),
          h('button', { type: 'button', style: btn, disabled: props.busy, onClick: () => props.onToggle(a.id, a.enabled) }, a.enabled === false ? '启用' : '停用'),
          h('button', { type: 'button', style: btn, disabled: props.busy, onClick: () => props.onRemove(a.id) }, '删除')
        ),
        h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center', padding: '0 0 6px', flexWrap: 'wrap' } },
          h('span', { style: muted }, '限额 Credit'),
          h('input', { type: 'number', min: '0', placeholder: '日', value: daily, style: Object.assign({}, inputStyle, { width: '72px' }), onChange: (e) => setDaily(e.target.value) }),
          h('input', { type: 'number', min: '0', placeholder: '周', value: weekly, style: Object.assign({}, inputStyle, { width: '72px' }), onChange: (e) => setWeekly(e.target.value) }),
          h('input', { type: 'number', min: '0', placeholder: '月', value: monthly, style: Object.assign({}, inputStyle, { width: '72px' }), onChange: (e) => setMonthly(e.target.value) }),
          h('button', { type: 'button', style: btn, disabled: props.busy, onClick: save }, '保存')
        )
      )
    }
    function PoolCard() {
      const [pool, setPool] = React.useState(null)
      const [error, setError] = React.useState('')
      const [notice, setNotice] = React.useState('')
      const [keyText, setKeyText] = React.useState('')
      const [labelText, setLabelText] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const load = () => {
        setError('')
        api('/pool').then(setPool).catch((e) => setError(e.message))
      }
      React.useEffect(load, [])
      const run = (task) => {
        setBusy(true)
        setError('')
        task().then(load).catch((e) => setError(e.message)).finally(() => setBusy(false))
      }
      const add = () => {
        const key = keyText.trim()
        if (!key) return setError('请先填入 API Key')
        run(() => api('/pool', { method: 'POST', body: JSON.stringify({ apiKey: key, label: labelText.trim() }) }).then(() => {
          setKeyText(''); setLabelText('')
        }))
      }
      const remove = (id) => run(() => api('/pool?id=' + encodeURIComponent(id), { method: 'DELETE' }))
      const toggle = (id, enabled) => run(() => api('/pool/enable', { method: 'POST', body: JSON.stringify({ id: id, enabled: !enabled }) }))
      const saveLimits = (id, lim) => run(() => api('/pool/limits', { method: 'POST', body: JSON.stringify(Object.assign({ id: id }, lim)) }).then(() => { var acc = (pool && pool.accounts || []).find((x) => x.id === id); var nm = (acc && (acc.label || acc.consumer)) || (acc && acc.key) || id; setNotice(nm + ' 限额已保存 · 日 ' + lim.daily + ' / 周 ' + lim.weekly + ' / 月 ' + lim.monthly); setTimeout(() => setNotice(''), 3000) }))
      const accounts = pool && Array.isArray(pool.accounts) ? pool.accounts : []
      return h(Card, { title: 'API Key 账号池', subtitle: (pool ? pool.enabled + '/' + pool.total + ' 把可用 · ' + pool.rotation + ' 轮换' : '读取中…') + (pool && pool.file ? ' · ' + pool.file : '') },
        error ? h('div', { style: errStyle }, error) : null,
        notice ? h('div', { style: { position: 'fixed', left: '50%', bottom: '24px', transform: 'translateX(-50%)', zIndex: 9999, padding: '10px 16px', borderRadius: '8px', background: 'var(--dsw-alias-bg-layer-3, #1f2229)', color: 'var(--dsw-alias-state-success-primary, #30a46c)', border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.2))', boxShadow: '0 4px 16px rgba(0,0,0,.25)', fontSize: '13px', maxWidth: '90vw' } }, notice) : null,
        h('div', { style: { display: 'flex', gap: '8px', marginBottom: '8px', flexWrap: 'wrap' } },
          h('input', { style: Object.assign({}, inputStyle, { flex: '1 1 260px' }), type: 'password', value: keyText, placeholder: 'api-key-…', onChange: (e) => setKeyText(e.target.value) }),
          h('input', { style: Object.assign({}, inputStyle, { flex: '0 1 120px' }), value: labelText, placeholder: '备注（可选）', onChange: (e) => setLabelText(e.target.value) }),
          h('button', { type: 'button', style: btn, disabled: busy, onClick: add }, '添加')
        ),
        accounts.length === 0
          ? h('div', { style: muted }, '池里还没有 Key，添加一把即可用于模型调用与用量查询。')
          : h('div', null, accounts.map((a) => h(PoolRow, {
            key: a.id, a: a, busy: busy,
            onToggle: toggle, onRemove: remove, onLimits: saveLimits,
          })))
      )
    }

    function ModelCard() {
      const [data, setData] = React.useState(null)
      const [error, setError] = React.useState('')
      const [batchValue, setBatchValue] = React.useState('131072')
      const load = () => {
        setError('')
        api('/model-settings').then(setData).catch((e) => setError(e.message))
      }
      React.useEffect(load, [])
      const run = (task) => task().then(load).catch((e) => setError(e.message))
      const toggle = (id, visible) => run(() => api('/model-visibility', { method: 'POST', body: JSON.stringify({ id: id, visible: visible }) }))
      const setMode = (mode) => run(() => api('/model-mode', { method: 'POST', body: JSON.stringify({ mode: mode }) }))
      const setContext = (id, value) => run(() => api('/model-context-window', { method: 'POST', body: JSON.stringify({ id: id, contextWindow: Number(value) || 0 }) }))
      const EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']
      const setCaps = (id, patch) => run(() => api('/model-capabilities', { method: 'POST', body: JSON.stringify(Object.assign({ id: id }, patch)) }))
      // Loop over the single-model route: a running host may not have the
      // newer /batch route loaded yet, but /model-context-window is always there.
      const batchApplyAll = () => {
        const n = Number(batchValue)
        if (!(n > 0)) return setError('请填有效的上下文长度（tokens）')
        const ids = rows.map((m) => m.id)
        if (!ids.length) return setError('目录为空，没有可设置的模型')
        return run(async () => {
          for (const id of ids) {
            await api('/model-context-window', { method: 'POST', body: JSON.stringify({ id: id, contextWindow: n }) })
          }
        })
      }
      const rows = data && Array.isArray(data.models) ? data.models : []
      return h(Card, { title: '模型', subtitle: '控制哪些模型出现在对话的模型下拉；credit 为计量系数（Credit / 百万 tokens）' },
        error ? h('div', { style: errStyle }, error) : null,
        h('div', { style: Object.assign({}, muted, { marginBottom: '8px', lineHeight: '1.6' }) }, '显示模式：全部 = 网关所有模型都出现（可逐个取消勾选来隐藏）；仅勾选 = 只有下面打勾的模型才出现。改完立刻生效，无需重启。'),
        h('div', { style: { display: 'flex', gap: '6px', marginBottom: '8px' } },
          [['all', '全部模型'], ['whitelist', '仅勾选的']].map(([mode, label]) => {
            const active = Boolean(data && data.mode === mode)
            return h('button', {
              key: mode, type: 'button', 'aria-pressed': active,
              style: Object.assign({}, btn, {
                background: active ? '#3b7ddd' : 'transparent',
                color: active ? '#ffffff' : 'var(--dsw-alias-label-secondary, #666)',
                border: active ? '1px solid #3b7ddd' : '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.35))',
              }),
              onClick: () => setMode(mode),
            }, (active ? '✓ ' : '') + label)
          })
        ),
        h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap', marginBottom: '8px' } },
          h('span', { style: muted }, '批量上下文'),
          [131072, 262144, 524288, 1048576].map((n) => h('button', {
            key: n, type: 'button', style: btn,
            onClick: () => setBatchValue(String(n)),
          }, String(n / 1024) + 'k')),
          h('input', { type: 'number', min: '0', step: '1000', style: Object.assign({}, inputStyle, { width: '100px' }), value: batchValue, title: '上下文窗口 tokens', onChange: (e) => setBatchValue(e.target.value) }),
          h('button', { type: 'button', style: btn, onClick: batchApplyAll }, '应用到全部')
        ),
        rows.length === 0
          ? h('div', { style: muted }, '目录为空：先用池中 Key 拉取一次 /v1/models。')
          : h('div', null, rows.map((m) => {
            const efforts = Array.isArray(m.efforts) ? m.efforts : []
            const toggleEffort = (e) => {
              const next = efforts.indexOf(e) >= 0 ? efforts.filter((x) => x !== e) : EFFORTS.filter((x) => x === e || efforts.indexOf(x) >= 0)
              setCaps(m.id, { efforts: next })
            }
            return h('div', { key: m.id, style: rowStyle },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', width: '100%' } },
                h('input', { type: 'checkbox', checked: Boolean(m.visible), title: '出现在对话模型下拉', onChange: (e) => toggle(m.id, e.target.checked) }),
                h('span', { style: { flex: '1 1 auto', fontSize: '12px' } }, m.name),
                h('span', { style: muted }, m.credit === null ? '--' : m.credit + 'x'),
                h('input', { type: 'number', min: '0', step: '1000', style: Object.assign({}, inputStyle, { width: '84px' }), value: m.contextWindow || '', placeholder: '上下文 ' + Math.round((data && data.defaultContextWindow || 131072) / 1000) + 'k', title: '上下文窗口 tokens，留空用默认值', onChange: (e) => setContext(m.id, e.target.value) })
              ),
              h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', paddingLeft: '22px' } },
                h('label', { style: Object.assign({}, muted, { display: 'inline-flex', alignItems: 'center', gap: '4px' }) },
                  h('input', { type: 'checkbox', checked: Boolean(m.supportsImages), onChange: (e) => setCaps(m.id, { supportsImages: e.target.checked }) }), '图片'),
                h('span', { style: muted }, '思考'),
                EFFORTS.map((e) => h('button', {
                  key: e, type: 'button', style: Object.assign({}, btn, { padding: '2px 7px', fontSize: '11px', background: efforts.indexOf(e) >= 0 ? '#3b7ddd' : 'transparent', color: efforts.indexOf(e) >= 0 ? '#fff' : 'var(--dsw-alias-label-secondary, #666)', border: efforts.indexOf(e) >= 0 ? '1px solid #3b7ddd' : '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.35))' }),
                  onClick: () => toggleEffort(e),
                }, e))
              )
            )
          }))
      )
    }

    let summaryRefreshing = false
    function ComposerChip(props) {
      const [data, setData] = React.useState(null)
      const [refreshing, setRefreshing] = React.useState(false)
      const [refreshError, setRefreshError] = React.useState('')
      React.useEffect(() => {
        let alive = true
        const load = () => api('/summary').then((v) => { if (alive && !summaryRefreshing) setData(v) }).catch(() => {})
        load()
        const timer = setInterval(load, 5 * 60_000)
        return () => { alive = false; clearInterval(timer) }
      }, [])
      const useProjection = props && props.useProjection
      const projection = useProjection ? useProjection('modelSelection') : null
      const provider = (projection && (projection.next || projection.lastUsed) || {}).provider
      if (provider && provider !== 'blueregion') return null
      if (!data) return null
      const creditText = (n) => (Number.isInteger(n) ? String(n) : Number(n).toFixed(1));
      const fmt = (x) => {
        if (!x) return '--';
        const used = x.credit === null || x.credit === undefined ? '--' : creditText(x.credit);
        return used + '/' + (x.limit > 0 ? x.limit : '--');
      }
      const showDaily = Boolean(data.daily && data.daily.limit > 0);
      const showWeekly = Boolean(data.weekly && data.weekly.limit > 0);
      const showMonthly = Boolean(data.monthly && data.monthly.limit > 0);
      if (!showDaily && !showWeekly && !showMonthly) return null;
      const segments = [];
      if (showDaily) segments.push('日 ' + fmt(data.daily));
      if (showWeekly) segments.push('周 ' + fmt(data.weekly));
      if (showMonthly) segments.push('月 ' + fmt(data.monthly));
      const refreshAll = () => {
        summaryRefreshing = true
        setRefreshing(true)
        return api('/summary/refresh', { method: 'POST' })
          .then((v) => { setData(v); setRefreshError(v && v.stale ? '刷新未取到完整数据，暂时沿用上次结果' : '') })
          .catch((e) => setRefreshError('刷新失败：' + (e && e.message ? e.message : '未知错误')))
          .finally(() => { summaryRefreshing = false; setRefreshing(false) })
      };
      return h('span', { 'data-dsh-blueregion-composer': '', style: { display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '11px', whiteSpace: 'nowrap', color: 'var(--dsw-alias-label-secondary, #999)' } },
        h('button', { type: 'button', title: '刷新账号池全部用量', disabled: refreshing, onClick: refreshAll, style: { appearance: 'none', border: 'none', background: 'transparent', color: 'var(--dsw-alias-brand-primary, #3b7ddd)', cursor: 'pointer', padding: '0 2px', fontSize: '12px', lineHeight: '1' } }, refreshing ? '…' : '↻'),
        h('span', { title: refreshError || (data.stale ? '上次完整结果；本次刷新未取到完整数据' : '') }, (data.stale ? '~ ' : '') + segments.join(' · '))
      )
    }
    function UsageCard() {
      const [window, setWindow] = React.useState('today')
      const [summary, setSummary] = React.useState(null)
      const [error, setError] = React.useState('')
      const load = () => {
        setError('')
        api('/summary').then(setSummary).catch((e) => setError(e.message))
      }
      React.useEffect(load, [])
      const report = summary && summary.reports && (window === 'today' ? summary.reports.daily : summary.reports[window])
      const t = report && report.totals
      const tabs = [['today', '今日'], ['week', '本周'], ['month', '本月']]
      return h(Card, { title: '用量', subtitle: '逐 Key 查询后汇总；Key 归属不混淆', right: h('button', { type: 'button', style: btn, onClick: load }, '刷新') },
        h('div', { role: 'tablist', style: { display: 'flex', gap: '6px', marginBottom: '10px' } },
          tabs.map(([id, label]) => h('button', {
            key: id, type: 'button', role: 'tab', 'aria-selected': window === id,
            style: Object.assign({}, btn, {
              background: window === id ? '#3b7ddd' : 'transparent',
              color: window === id ? '#ffffff' : 'var(--dsw-alias-label-secondary, #666)',
              border: window === id ? '1px solid #3b7ddd' : '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.35))',
            }),
            onClick: () => setWindow(id),
          }, label))
        ),
        error ? h('div', { style: errStyle }, error) : null,
        !t ? h('div', { style: muted }, '读取中…') : h('div', null,
          h('div', { style: { display: 'flex', gap: '12px', flexWrap: 'wrap', marginBottom: '10px' } },
            h('div', null, h('div', { style: titleStyle }, abbrev(t.totalTokens)), h('div', { style: muted }, 'tokens')),
            h('div', null, h('div', { style: titleStyle }, t.credit === null ? '--' : t.credit.toFixed(2)), h('div', { style: muted }, 'credit')),
            h('div', null, h('div', { style: titleStyle }, String(t.requestCount)), h('div', { style: muted }, '请求')),
            h('div', null, h('div', { style: titleStyle }, report.available + '/' + report.accounts.length), h('div', { style: muted }, 'Key 可用')),
          ),
          (report.accounts || []).map((a) => h('div', { key: a.id, style: rowStyle },
            h('span', { style: { flex: '1 1 auto', fontFamily: 'monospace', fontSize: '12px' } }, a.key),
            a.ok
              ? h('span', { style: muted }, abbrev(a.usage.totalTokens) + ' tokens' + (a.usage.credit !== null ? ' · ' + a.usage.credit.toFixed(2) + ' credit' : ''))
              : h('span', { style: errStyle }, a.error.code + ': ' + a.error.message)
          ))
        )
      )
    }

    function InfoCard() {
      const [info, setInfo] = React.useState(null)
      React.useEffect(() => { api('/health').then(setInfo).catch(() => {}) }, [])
      return h(Card, { title: '网关', subtitle: '模型页里也有「蓝区火山网关」provider 卡片' },
        h('div', { style: rowStyle }, h('span', { style: muted }, '地址'),
          h('span', { style: { fontSize: '12px', wordBreak: 'break-all' } }, info ? info.baseUrl : '读取中…')),
        h('div', { style: rowStyle }, h('span', { style: muted }, '全局限额'),
          h('span', { style: { fontSize: '12px' } }, info && info.limits ? '日 ' + (info.limits.dailyCreditLimit || '--') + ' / 周 ' + (info.limits.weeklyCreditLimit || '--') + ' / 月 ' + (info.limits.monthlyCreditLimit || '--') : '--')),
        h('div', { style: rowStyle }, h('span', { style: muted }, '轮换策略'),
          h('span', { style: { fontSize: '12px' } }, info ? info.rotation : '--')),
        h('div', { style: Object.assign({}, muted, { marginTop: '10px' }) },
          '命令：/blueregion-add <key> · /blueregion-pool · /blueregion-usage · /blueregion-models')
      )
    }

    function Bars(props) {
      const rows = Array.isArray(props.rows) ? props.rows : []
      const key = props.keyName || 'total_tokens'
      const vals = rows.map((r) => Math.max(0, Number(r && r[key]) || 0))
      const max = Math.max(1, ...vals)
      const w = 100 / Math.max(1, rows.length)
      return h('svg', { viewBox: '0 0 100 40', preserveAspectRatio: 'none', style: { width: '100%', height: '84px', display: 'block' } },
        vals.map((v, i) => h('rect', {
          key: i,
          x: (i * w + 0.4).toFixed(2),
          y: (40 - 38 * v / max).toFixed(2),
          width: Math.max(0.5, w - 0.8).toFixed(2),
          height: Math.max(0.5, 38 * v / max).toFixed(2),
          fill: props.color || '#3b7ddd',
          opacity: 0.85,
        }))
      )
    }

    function RankRows(props) {
      const rows = (Array.isArray(props.rows) ? props.rows : []).slice(0, 6)
      const key = props.keyName || 'total_tokens'
      const max = Math.max(1, ...rows.map((r) => Math.max(0, Number(r && r[key]) || 0)))
      return h('div', null, rows.map((r, i) => h('div', { key: i, style: { marginBottom: '7px', fontSize: '12px' } },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: '8px', marginBottom: '3px' } },
          h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, String(r.model || r.name || r.provider || i)),
          h('span', { style: muted }, abbrev(r[key]))
        ),
        h('div', { style: { height: '5px', borderRadius: '3px', background: 'var(--dsw-alias-bg-layer-1, rgba(128,128,128,0.12))' } },
          h('div', { style: { height: '100%', borderRadius: '3px', background: props.color || '#3b7ddd', width: (100 * Math.max(0, Number(r[key]) || 0) / max).toFixed(1) + '%' } })
        )
      )))
    }

    function PanelPage() {
      // The original panel sizes ECharts via flex:1; inside the DSH iframe the
      // container starts at ~0 height, so canvases collapse into a thin strip.
      // Pin chart height explicitly once the same-origin iframe has loaded.
      const fixCharts = (e) => {
        try {
          const d = e.target.contentDocument;
          if (!d || !d.head) return;
          const s = d.createElement('style');
          s.textContent = '.chart-tall{flex:none!important;height:300px!important;min-height:300px!important}.card-state.hidden{display:none!important}';
          d.head.appendChild(s);
          setTimeout(() => { try { if (d.defaultView.BRU && d.defaultView.BRU.charts) d.defaultView.BRU.charts.resizeAll(); } catch (_) {} }, 600);
        } catch (_) {}
      };
      return h('iframe', {
        src: '/blueregion/panel/index.html',
        title: 'BlueRegion Usage',
        onLoad: fixCharts,
        style: { width: '100%', height: '100vh', border: '0', background: '#fff', display: 'block' },
      })
    }

    function BlueregionSection() {
      const [tab, setTab] = React.useState('pool')
      const tabs = [['pool', '账号池'], ['models', '模型'], ['usage', '用量'], ['gateway', '网关'], ['dashboard', '看板']]
      const panel = tab === 'models' ? h(ModelCard)
        : tab === 'usage' ? h(UsageCard)
        : tab === 'gateway' ? h(InfoCard)
        : tab === 'dashboard' ? h(PanelPage)
        : h(PoolCard)
      return h('div', { 'data-dsh-blueregion-panel': '', style: { padding: '8px 0' } },
        h('div', { role: 'tablist', style: { display: 'flex', gap: '6px', paddingBottom: '10px', borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.2))' } },
          tabs.map(([id, label]) => h('button', {
            key: id, type: 'button', role: 'tab', 'aria-selected': tab === id,
            style: Object.assign({}, btn, {
              background: tab === id ? '#3b7ddd' : 'transparent',
              color: tab === id ? '#ffffff' : 'var(--dsw-alias-label-secondary, #666)',
              border: tab === id ? '1px solid #3b7ddd' : '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.35))',
            }),
            onClick: () => setTab(id),
          }, label))
        ),
        panel
      )
    }

    function claimNavIcon() {
      if (typeof document === 'undefined') return
      const nav = document.querySelector('[role="dialog"] nav')
      if (!nav) return
      for (const row of nav.querySelectorAll('button')) {
        if ((row.textContent || '').trim() === NAV_LABEL) row.setAttribute(NAV_ATTR, '')
      }
    }

    function PanelIcon() {
      return h('svg', {
        'data-dsh-blueregion-panel-icon': '',
        viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: '1.3', strokeLinecap: 'round', strokeLinejoin: 'round',
        style: { width: '18px', height: '18px', display: 'block' },
      },
        h('path', { d: 'M2.5 13.5h11' }),
        h('path', { d: 'M4.5 13.5V9' }),
        h('path', { d: 'M8 13.5V5.5' }),
        h('path', { d: 'M11.5 13.5V7.5' })
      )
    }
    function apply(ctx) {
      // Host slots may be declared after this module applies; inject() waits for them.
      // A direct ctx.slots.register here silently lost the row on a fresh restart.
      try {
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: 'blueregion', order: 2, label: () => '蓝区看板' }, PanelIcon))
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'blueregion', label: '蓝区看板', inject: () => ({ surface: 'page' }) }, PanelPage))
      } catch (e) {
        console.warn('[blueregion] sidebar panel 注册失败：', e)
      }
      try {
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: SECTION_ID, order: 35, label: NAV_LABEL,
        }, BlueregionSection))
      } catch (e) {
        console.warn('[blueregion] settings.section 注册失败：', e)
      }
      try {
        ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
          name: 'conversation.input.right', id: 'blueregion-composer-usage', order: 4,
          inject: () => ({}),
        }, ComposerChip))
      } catch (e) {
        console.warn('[blueregion] composer slot 注册失败：', e)
      }
      ctx.effect(() => {
        if (typeof document === 'undefined') return () => {}
        const tag = document.createElement('style')
        tag.textContent = '[' + NAV_ATTR + '] > svg { display: none; } [' + NAV_ATTR + ']::before { content: ""; flex: none; width: 16px; height: 16px; background-color: currentColor; -webkit-mask-image: url("' + MASK + '"); mask-image: url("' + MASK + '"); -webkit-mask-repeat: no-repeat; mask-repeat: no-repeat; -webkit-mask-position: center; mask-position: center; -webkit-mask-size: contain; mask-size: contain; }'
        document.head.appendChild(tag)
        claimNavIcon()
        const observer = typeof MutationObserver === 'undefined' ? null : new MutationObserver(claimNavIcon)
        if (observer) observer.observe(document.body, { childList: true, subtree: true })
        return () => {
          tag.remove()
          if (observer) observer.disconnect()
          for (const row of document.querySelectorAll('[' + NAV_ATTR + ']')) row.removeAttribute(NAV_ATTR)
        }
      }, 'blueregion: settings nav icon')
    }

    exports.apply = apply
    exports.inject = ['slots']
    exports.__test = { BlueregionSection, PoolCard, PoolRow, ModelCard, ComposerChip, UsageCard, PanelPage, PanelIcon, NAV_LABEL, SECTION_ID, api, abbrev, claimNavIcon }
    return module.exports
  },
})