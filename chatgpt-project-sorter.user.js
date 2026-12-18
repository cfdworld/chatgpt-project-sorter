
// ==UserScript==
// @name         ChatGPT Project Sorter
// @name:zh-CN   ChatGPT 项目与聊天名称自动排序
// @namespace    local.chatgpt.project.sort
// @version      3.3.0
// @description  High performance project and conversation sorting
// @match        https://chatgpt.com/*
// @match        https://chat.openai.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @run-at       document-idle
// @noframes
// @license      MIT
// ==/UserScript==

(() => {
    'use strict';

    const P = '[data-app-action-sidebar-project-row]';
    const W = '[data-chatgpt-project-conversation-drop-target]';
    const C = '[data-sidebar-archive-chatgpt-id]';
    const T = '[data-thread-title]';
    const L = 'a[data-interactive-row-link]';

    const PK = 'project_sort_mode';
    const CK = 'project_chat_sort_mode';

    const DEBOUNCE = 120;
    const SCROLL_IDLE = 400;

    const collator = new Intl.Collator(
        'zh-Hans-CN-u-co-pinyin',
        {
            numeric: true,
            sensitivity: 'base'
        }
    );

    const readMode = k => {
        const v = GM_getValue(k, 'asc');

        return ['asc', 'desc', 'off'].includes(v)
            ? v
            : 'asc';
    };

    let pm = readMode(PK);
    let cm = readMode(CK);

    let timer;
    let lastScroll = -Infinity;
    let projectDirty = true;
    let allChats = true;

    const dirty = new Set();
    const chatStates = new Map();
    const projectState = new Map();

    const stats = {
        runs: 0,
        writes: 0,
        cacheHits: 0,
        lastMs: 0,
        maxMs: 0,
        projectScans: 0,
        chatScans: 0
    };

    let report = [];

    const text = (el, sel) =>
        el.querySelector(sel)?.textContent?.trim() || '';

    const normalize = s =>
        String(s || '')
            .replace(/^g-p-/, '')
            .toLowerCase();

    // =====================================================
    // 1. 高性能公共容器识别
    // =====================================================

    function groups(rows, selector, boundary, start, info) {
        const counts = new WeakMap();
        const candidates = new WeakMap();
        const result = new Map();

        // 单次建立节点计数索引
        for (const row of rows) {
            for (let n = row; n; n = n.parentElement) {
                counts.set(n, (counts.get(n) || 0) + 1);

                if (n === boundary) break;
            }
        }

        for (const row of rows) {
            const data = info(row);

            if (!data?.name) continue;

            let item = start(row);

            if (!item) continue;

            for (
                let depth = 0;
                item && depth < 24;
                depth++
            ) {
                const parent = item.parentElement;

                if (
                    !parent ||
                    parent === boundary ||
                    parent.matches('html,body,main,nav,aside')
                ) {
                    break;
                }

                if (
                    boundary &&
                    !boundary.contains(parent)
                ) {
                    break;
                }

                let c = candidates.get(parent);

                // 缓存公共容器识别结果
                if (!c) {
                    const items = [...parent.children]
                        .filter(x => counts.get(x) === 1);

                    c = {
                        items: new Set(items),

                        valid:
                            items.length >= 2 &&
                            counts.get(parent) === items.length
                    };

                    candidates.set(parent, c);
                }

                if (c.valid && c.items.has(item)) {
                    if (!result.has(parent)) {
                        result.set(parent, new Map());
                    }

                    result.get(parent).set(item, data);

                    break;
                }

                if (counts.get(parent) !== 1) {
                    break;
                }

                item = parent;
            }
        }

        return result;
    }

    // =====================================================
    // 2. 增量 CSS 样式管理
    // =====================================================

    function restore(el, prop, old) {
        if (
            el.style.getPropertyValue(prop) !== old.applied ||
            el.style.getPropertyPriority(prop) !== 'important'
        ) {
            return;
        }

        if (old.value) {
            el.style.setProperty(
                prop,
                old.value,
                old.priority
            );
        } else {
            el.style.removeProperty(prop);
        }

        stats.writes++;
    }

    function clearState(state) {
        for (const entry of state.values()) {
            for (const [el, props] of entry.styles) {
                for (const [p, old] of props) {
                    restore(el, p, old);
                }
            }
        }

        state.clear();
    }

    function apply(entry, desired) {

        // 恢复不再需要的样式
        for (const [el, props] of entry.styles) {
            for (const [p, old] of props) {
                if (!desired.get(el)?.has(p)) {
                    restore(el, p, old);
                    props.delete(p);
                }
            }

            if (!props.size) {
                entry.styles.delete(el);
            }
        }

        // 仅写入实际发生变化的 CSS
        for (const [el, props] of desired) {
            for (const [p, v] of props) {

                let saved = entry.styles.get(el);

                if (!saved) {
                    saved = new Map();
                    entry.styles.set(el, saved);
                }

                let old = saved.get(p);

                if (!old) {
                    old = {
                        value:
                            el.style.getPropertyValue(p),

                        priority:
                            el.style.getPropertyPriority(p),

                        computed:
                            getComputedStyle(el)
                                .getPropertyValue(p)
                    };

                    saved.set(p, old);
                }

                if (
                    el.style.getPropertyValue(p) !== v ||
                    el.style.getPropertyPriority(p) !== 'important'
                ) {
                    el.style.setProperty(
                        p,
                        v,
                        'important'
                    );

                    stats.writes++;
                }

                old.applied = v;
            }
        }
    }

    // =====================================================
    // 3. 缓存与增量排序引擎
    // =====================================================

    function update(state, found, mode, type) {

        // 清理失效列表
        for (const [parent, entry] of state) {
            if (
                !found.has(parent) ||
                mode === 'off'
            ) {
                apply(entry, new Map());
                state.delete(parent);
            }
        }

        if (mode === 'off') return;

        for (const [parent, items] of found) {

            let entry = state.get(parent);

            if (!entry) {
                entry = {
                    styles: new Map(),
                    children: [],
                    names: [],
                    mode: null
                };

                state.set(parent, entry);
            }

            const children = [...parent.children];

            const names = children.map(
                x => items.get(x)?.name ?? null
            );

            // 检查已应用样式是否完整
            const intact = [...entry.styles].every(
                ([el, ps]) =>
                    [...ps].every(
                        ([p, o]) =>
                            el.style.getPropertyValue(p)
                                === o.applied &&
                            el.style.getPropertyPriority(p)
                                === 'important'
                    )
            );

            // 缓存命中：跳过整个列表的重复排序
            if (
                entry.mode === mode &&
                children.length === entry.children.length &&
                children.every(
                    (x, i) =>
                        x === entry.children[i] &&
                        names[i] === entry.names[i]
                ) &&
                intact
            ) {
                stats.cacheHits++;
                continue;
            }

            const css = new WeakMap();

            const original = (el, p) => {
                const old = entry.styles.get(el)?.get(p);

                if (old) return old.computed;

                if (!css.has(el)) {
                    css.set(el, getComputedStyle(el));
                }

                return css.get(el).getPropertyValue(p);
            };

            const desired = new Map();

            const want = (el, p, v) => {
                if (!desired.has(el)) {
                    desired.set(el, new Map());
                }

                desired.get(el).set(p, String(v));
            };

            const pure = children.every(
                x => items.has(x)
            );

            const display = original(parent, 'display');

            const contents = children.filter(
                x => original(x, 'display') === 'contents'
            );

            let ok =
                items.size >= 2 &&
                !children.some(
                    x => Number(original(x, 'order') || 0) !== 0
                );

            // 防止跨项目聊天混排
            if (
                type === 'chat' &&
                (
                    parent.querySelector(P) ||
                    new Set(
                        [...items.values()].map(
                            x => x.projectId
                        )
                    ).size !== 1
                )
            ) {
                ok = false;
            }

            if (contents.length && !pure) {
                ok = false;
            }

            // 适配 block / contents / flex / grid
            if (['block', 'contents'].includes(display)) {
                if (!pure) {
                    ok = false;
                } else {
                    want(parent, 'display', 'flex');
                    want(parent, 'flex-direction', 'column');
                }

            } else if (
                ['flex', 'inline-flex'].includes(display)
            ) {
                if (
                    original(parent, 'flex-direction') !== 'column'
                ) {
                    ok = false;
                }

            } else if (
                !['grid', 'inline-grid'].includes(display)
            ) {
                ok = false;
            }

            if (ok) {

                // 处理 display: contents 包装层
                for (const el of contents) {
                    want(el, 'display', 'block');
                }

                const sorted = children
                    .filter(x => items.has(x))
                    .sort(
                        (a, b) =>
                            collator.compare(
                                items.get(a).name,
                                items.get(b).name
                            ) * (mode === 'desc' ? -1 : 1)
                    );

                let i = 0;

                children.forEach(
                    (el, pos) => {
                        want(
                            items.has(el)
                                ? sorted[i++]
                                : el,
                            'order',
                            pos
                        );
                    }
                );

                want(
                    parent,
                    'overflow-anchor',
                    'none'
                );

            } else {
                desired.clear();
            }

            apply(entry, desired);

            entry.children = children;
            entry.names = names;
            entry.mode = mode;

            report.push({
                type,
                count: items.size,
                status: ok
                    ? 'Sorted'
                    : 'Unsupported layout'
            });
        }
    }

    // =====================================================
    // 4. 项目列表扫描
    // =====================================================

    function scanProjects() {
        stats.projectScans++;

        const rows = [
            ...document.querySelectorAll(P)
        ];

        update(
            projectState,

            groups(
                rows,
                P,
                null,

                r => r.closest(W),

                r => ({
                    name:
                        text(r, '[data-marquee-content]') ||
                        r.getAttribute(
                            'data-app-action-sidebar-project-label'
                        )
                })
            ),

            pm,
            'project'
        );
    }

    // =====================================================
    // 5. 项目内部聊天局部扫描
    // =====================================================

    function scanChats(wrap) {
        stats.chatScans++;

        let state = chatStates.get(wrap);

        if (!state) {
            state = new Map();
            chatStates.set(wrap, state);
        }

        const owners = wrap.querySelectorAll(P);

        if (
            owners.length !== 1 ||
            cm === 'off'
        ) {
            clearState(state);
            return;
        }

        const owner = normalize(
            owners[0].getAttribute(
                'data-app-action-sidebar-project-id'
            )
        );

        const rows = [
            ...wrap.querySelectorAll(C)
        ];

        update(
            state,

            groups(
                rows,
                C,
                wrap,

                r => r,

                r => {
                    const href =
                        r.querySelector(L)
                            ?.getAttribute('href') || '';

                    let url;

                    try {
                        url = new URL(
                            href,
                            location.origin
                        );
                    } catch {
                        return null;
                    }

                    const m =
                        url.origin === location.origin &&
                        url.pathname.match(
                            /^\/g\/(g-p-[^/]+)\/c\/([^/]+)\/?$/
                        );

                    if (
                        !m ||
                        (
                            owner &&
                            owner !== normalize(m[1])
                        )
                    ) {
                        return null;
                    }

                    return {
                        projectId: m[1],

                        name:
                            text(
                                r,
                                T + ' [data-marquee-content]'
                            ) ||
                            text(r, T)
                    };
                }
            ),

            cm,
            'chat'
        );
    }

    // =====================================================
    // 6. 滚动位置保护
    // =====================================================

    function scrollPositions() {
        const set = new Set();

        for (
            const row of document.querySelectorAll(P)
        ) {
            for (
                let n = row.parentElement;
                n && !set.has(n);
                n = n.parentElement
            ) {
                set.add(n);
            }
        }

        return [...set]
            .filter(
                n =>
                    n.scrollHeight > n.clientHeight &&
                    /auto|scroll|overlay/.test(
                        getComputedStyle(n).overflowY
                    )
            )
            .map(
                n => [
                    n,
                    n.scrollTop,
                    n.scrollLeft
                ]
            );
    }

    // =====================================================
    // 7. 主排序控制器
    // =====================================================

    function run(force = false) {

        // 用户滚动期间暂停自动排序
        if (
            !force &&
            performance.now() - lastScroll < SCROLL_IDLE
        ) {
            schedule();
            return;
        }

        const start = performance.now();
        const before = stats.writes;

        report = [];

        const positions = scrollPositions();

        try {

            // 仅在项目列表变化时重新扫描
            if (projectDirty || force) {
                projectDirty = false;

                if (pm === 'off') {
                    clearState(projectState);
                } else {
                    scanProjects();
                }
            }

            // 清理已删除或关闭的项目状态
            for (const [w, s] of chatStates) {
                if (
                    !w.isConnected ||
                    cm === 'off'
                ) {
                    clearState(s);
                    chatStates.delete(w);
                }
            }

            // 聊天排序采用局部脏区域更新
            if (cm !== 'off') {
                const targets =
                    allChats || force
                        ? [...document.querySelectorAll(W)]
                        : [...dirty];

                for (const w of targets) {
                    if (w.isConnected) {
                        scanChats(w);
                    }
                }
            }

            allChats = false;
            dirty.clear();

        } catch (e) {
            console.error(
                '[Project Sorter]',
                e
            );

            projectDirty = true;
            allChats = true;
        }

        // 只有 CSS 发生变化才恢复滚动位置
        if (stats.writes !== before) {
            for (
                const [el, top, left] of positions
            ) {
                if (!el.isConnected) continue;

                if (
                    Math.abs(el.scrollTop - top) > 1
                ) {
                    el.scrollTop = top;
                }

                if (
                    Math.abs(el.scrollLeft - left) > 1
                ) {
                    el.scrollLeft = left;
                }
            }
        }

        // 实际性能统计
        stats.runs++;

        stats.lastMs = +(
            performance.now() - start
        ).toFixed(2);

        stats.maxMs = Math.max(
            stats.maxMs,
            stats.lastMs
        );
    }

    // =====================================================
    // 8. 调度机制
    // =====================================================

    function schedule() {

        // 已存在任务时不重复创建
        if (timer) return;

        timer = setTimeout(() => {
            timer = null;
            run();
        }, DEBOUNCE);
    }

    // =====================================================
    // 9. 滚动事件监听
    // =====================================================

    for (
        const type of [
            'wheel',
            'scroll',
            'touchmove'
        ]
    ) {
        document.addEventListener(
            type,

            e => {
                const n = e.target;

                if (
                    n instanceof Element &&
                    (
                        n.closest(W) ||
                        n.querySelector(P)
                    )
                ) {
                    lastScroll = performance.now();
                }
            },

            {
                capture: true,
                passive: true
            }
        );
    }

    // =====================================================
    // 10. Dirty Set 脏区域追踪
    // =====================================================

    const contains = (n, s) =>
        n instanceof Element &&
        (
            n.matches(s) ||
            n.querySelector(s)
        );

    new MutationObserver(ms => {

        let changed = false;

        for (const m of ms) {

            const el =
                m.target instanceof Element
                    ? m.target
                    : m.target.parentElement;

            if (!el) continue;

            const wrap = el.closest(W);

            const nodes =
                m.type === 'childList'
                    ? [
                        ...m.addedNodes,
                        ...m.removedNodes
                    ]
                    : [];

            // 项目列表发生变化
            if (
                el.closest(P) ||
                nodes.some(
                    n =>
                        contains(n, P) ||
                        contains(n, W)
                )
            ) {
                projectDirty = true;
                changed = true;

                if (!wrap) {
                    allChats = true;
                }
            }

            // 仅标记发生变化的项目聊天列表
            if (
                wrap &&
                (
                    el.closest(C) ||
                    el.closest(P) ||
                    nodes.some(
                        n => contains(n, C)
                    )
                )
            ) {
                dirty.add(wrap);
                changed = true;

            } else if (
                nodes.some(
                    n => contains(n, W)
                )
            ) {
                allChats = true;
                changed = true;
            }
        }

        if (
            changed &&
            (
                pm !== 'off' ||
                cm !== 'off'
            )
        ) {
            schedule();
        }

    }).observe(document.body, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,

        attributeFilter: [
            'data-app-action-sidebar-project-label',
            'data-app-action-sidebar-project-id',
            'data-thread-title',
            'data-sidebar-archive-chatgpt-id',
            'href',
            'aria-expanded'
        ]
    });

    // =====================================================
    // 11. 独立排序设置
    // =====================================================

    function mode(key, v) {
        if (key === PK) {
            pm = v;
            projectDirty = true;
        } else {
            cm = v;
            allChats = true;
        }

        GM_setValue(key, v);

        schedule();
    }

    // =====================================================
    // 12. Tampermonkey 菜单
    // =====================================================

    for (
        const [key, label] of [
            [PK, '项目'],
            [CK, '聊天']
        ]
    ) {
        for (
            const [v, name] of [
                ['asc', '升序 A → Z'],
                ['desc', '降序 Z → A'],
                ['off', '默认顺序']
            ]
        ) {
            GM_registerMenuCommand(
                label + '排序：' + name,

                () => mode(key, v)
            );
        }
    }

    GM_registerMenuCommand(
        '全部重新排序 / 性能诊断',

        () => {
            run(true);

            console.table(report);
            console.table(stats);

            alert(
                'v3.3.0\n' +
                JSON.stringify(stats, null, 2)
            );
        }
    );

    GM_registerMenuCommand(
        '关闭全部排序',

        () => {
            mode(PK, 'off');
            mode(CK, 'off');
        }
    );

    // =====================================================
    // 13. 初始化
    // =====================================================

    schedule();

})();
