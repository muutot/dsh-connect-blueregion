// dsh-commands.js - slash-command registration extracted from the composition root.
import { commandArgs, maskKey } from './util.js';
import { aggregateUsage, formatUsage } from './usage.js';

const ok = (text) => ({ kind: 'success', text });
const fail = (text) => ({ kind: 'error', text });

export function registerCommands(ctx, deps) {
  const { logger, pool, quotaGuard, adapter, gateway, provider, limits, invalidateSummary } = deps;
  const commands = typeof ctx.get === 'function' ? ctx.get('commands', false) : undefined;
  if (!commands || typeof commands.register !== 'function') return null;
  const effectResult = ctx.effect(() => {
    const registrations = [
        commands.register({
          name: 'blueregion-add',
          description: '添加 API Key 到蓝区账号池：/blueregion-add <key> [备注]',
          recordInput: false,
          async handler(input) {
            const args = commandArgs(input);
            if (!args.length) return fail('用法：/blueregion-add <apiKey> [备注]');
            const row = pool.add(args[0], args.slice(1).join(' '));
            invalidateSummary();
            return ok('已加入账号池：' + maskKey(row.apiKey) + '（' + row.id + '），共 ' + pool.status().total + ' 把 Key，文件 ' + pool.file);
          },
        }),
        commands.register({
          name: 'blueregion-remove',
          description: '从账号池移除 API Key：/blueregion-remove <id或key>',
          recordInput: false,
          async handler(input) {
            const args = commandArgs(input);
            if (!args.length) return fail('用法：/blueregion-remove <id或key>，先用 /blueregion-pool 查看 id');
            const done = pool.remove(args[0]);
          if (done) { quotaGuard.invalidate(args[0]); invalidateSummary(); }
          return done ? ok('已移除：' + args[0]) : fail('账号池里没有：' + args[0]);
          },
        }),
        commands.register({
          name: 'blueregion-pool',
          description: '查看蓝区 API Key 账号池状态（Key 脱敏）',
          async handler() {
            const s = pool.status();
            const lines = ['蓝区账号池：' + s.enabled + '/' + s.total + ' 可用 · 轮换 ' + s.rotation, '文件：' + s.file];
            for (const a of s.accounts) {
              const state = a.quotaMs > 0 ? '限额(' + a.quotaWindow + ')' : a.coolingMs > 0 ? '冷却 ' + Math.ceil(a.coolingMs / 1000) + 's' : '就绪';
              lines.push('  ' + a.id + '  ' + a.key + (a.label ? '  ' + a.label : '') + '  ' + state + '  [' + a.source + ']');
            }
            return ok(lines.join('\n'));
          },
        }),
        commands.register({
          name: 'blueregion-usage',
          description: '查询账号池用量汇总：/blueregion-usage [today|week|month]',
          async handler(input) {
            const args = commandArgs(input);
            const window = ['today', 'week', 'month'].includes(args[0]) ? args[0] : 'today';
            try {
              const report = await aggregateUsage(gateway, pool, window);
              return ok(formatUsage(report, limits));
            } catch (err) {
              return fail('用量查询失败：' + (err?.message || err));
            }
          },
        }),
        commands.register({
          name: 'blueregion-models',
          description: '列出蓝区网关当前可用模型',
          async handler() {
            try {
              const models = await adapter.listModels(provider);
              return ok(models.length ? models.map((m) => '· ' + m.id + '  ' + m.name).join('\n') : '网关未返回模型');
            } catch (err) {
              return fail('模型目录获取失败：' + (err?.message || err));
            }
          },
        }),
        commands.register({
          name: 'blueregion-quota',
          description: '检查每把 Key 的日/周/月 Credit 限额与自动切换状态',
          async handler() {
            const lines = ['蓝区配额守卫（全局默认 日' + limits.dailyCreditLimit + ' / 周' + limits.weeklyCreditLimit + ' / 月' + limits.monthlyCreditLimit + '）'];
            for (const account of pool.accounts.filter((a) => a.enabled)) {
              const hit = await quotaGuard.check(account);
              const own = account.limits || {};
              lines.push('  ' + account.id + '  日' + (own.daily || limits.dailyCreditLimit || '--') + ' 周' + (own.weekly || limits.weeklyCreditLimit || '--') + ' 月' + (own.monthly || limits.monthlyCreditLimit || '--') + (hit ? '  ✗ ' + hit.window + ' 已用 ' + hit.credit.toFixed(2) : '  ✓ 未超限'));
            }
            return ok(lines.join('\n'));
          },
        }),
    ];
    return () => { for (const dispose of registrations) try { dispose(); } catch {} };
  });
  return typeof effectResult === 'function' ? effectResult : () => {};
}
