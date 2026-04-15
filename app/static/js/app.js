/**
 * Sirchmunk Burrow — 前端主逻辑
 */

// ---------------------------------------------------------------------------
// 全局状态
// ---------------------------------------------------------------------------
const APP = document.getElementById('app');
const USERNAME = APP?.dataset.username || '';
const IS_PUBLIC = APP?.dataset.isPublic === 'true';
const DOCS_ROOT = APP?.dataset.docsRoot || '/mnt/docs';

let currentPath = '';
let currentOwner = USERNAME;
let currentFileData = [];
let sortKey = 'name';
let sortAsc = true;
let fileTotal = 0;       // 服务端返回的文件总数
let fileSearchQuery = ''; // 当前搜索关键词（服务端过滤）
let _fileSearchTimer = null; // 搜索防抖定时器

// 当前活跃（点击）的树节点路径，用于高亮文件夹图标
let activeTreeOwner = '';
let activeTreePath = '';

// 文件选中集合（用于检索范围），key = 'owner:rel_path'
const selectedFiles = new Set();

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------
async function api(url, opts = {}) {
    const resp = await fetch(url, {
        headers: { 'Content-Type': 'application/json', ...opts.headers },
        ...opts,
    });
    if (!resp.ok) throw new Error(await resp.text());
    return resp.json();
}

function escHtml(s) {
    const d = document.createElement('div');
    d.textContent = s;
    return d.innerHTML;
}

function formatSize(bytes) {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / 1048576).toFixed(1) + ' MB';
}

/** 规范化路径：统一使用 /，去除连续斜杠和尾部斜杠 */
function normalizePath(p) {
    return p.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '');
}

/** 检查当前是否正在浏览公共知识库（非 public 用户浏览 public owner） */
function isViewingPublicAsNonPublic() {
    return !IS_PUBLIC && currentOwner === 'public';
}

// ---------------------------------------------------------------------------
// 目录树
// ---------------------------------------------------------------------------
function renderTree(container, node, owner, depth = 0) {
    const el = document.createElement('div');
    el.className = 'tree-node' + (depth === 0 ? ' tree-root' : '');
    el.style.paddingLeft = depth * 16 + 'px';

    const nodePath = normalizePath(node.rel_path || '');

    const label = document.createElement('span');
    label.className = 'tree-label';
    // Bug2 fix: 被点击（活跃）的文件夹显示打开图标 📂，其他显示关闭图标 📁
    const isActive = (owner === activeTreeOwner && nodePath === normalizePath(activeTreePath));
    label.textContent = (isActive ? '\u{1F4C2} ' : '\u{1F4C1} ') + node.name;
    label.dataset.owner = owner;
    label.dataset.path = nodePath;
    label.onclick = () => {
        activeTreeOwner = owner;
        activeTreePath = nodePath;
        currentOwner = owner;
        currentPath = node.rel_path || '';
        // 切换目录时重置搜索状态
        fileSearchQuery = '';
        const searchInput = document.getElementById('fileSearch');
        if (searchInput) searchInput.value = '';
        loadFileList();
        updateBreadcrumb();
        refreshTreeIcons();
    };
    el.appendChild(label);

    // 删除按钮（非根节点 + 当前用户拥有的目录才显示）
    if (nodePath && owner === USERNAME) {
        const delBtn = document.createElement('button');
        delBtn.className = 'tree-del-btn';
        delBtn.title = '删除此文件夹';
        delBtn.textContent = '删除';
        delBtn.onclick = (e) => {
            e.stopPropagation();
            confirmTreeDelete(owner, node.rel_path, node.name, node.children && node.children.length > 0);
        };
        el.appendChild(delBtn);
    }

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'tree-check';
    cb.dataset.owner = owner;
    cb.dataset.path = node.rel_path || '';
    cb.title = '加入检索范围';
    cb.addEventListener('change', syncScopeFromTree);
    el.appendChild(cb);

    container.appendChild(el);

    if (node.children) {
        const limit = 200;
        const kids = node.children.slice(0, limit);
        kids.forEach(child => renderTree(container, child, owner, depth + 1));
        if (node.children.length > limit) {
            const more = document.createElement('div');
            more.className = 'tree-more';
            more.style.paddingLeft = (depth + 1) * 16 + 'px';
            more.textContent = `... 还有 ${node.children.length - limit} 个目录`;
            container.appendChild(more);
        }
    }
}

/** 刷新所有树节点的文件夹图标（不重建 DOM） */
function refreshTreeIcons() {
    document.querySelectorAll('.tree-label').forEach(label => {
        const owner = label.dataset.owner;
        const path = normalizePath(label.dataset.path || '');
        const isActive = (owner === activeTreeOwner && path === normalizePath(activeTreePath));
        const name = label.textContent.replace(/^[\u{1F4C1}\u{1F4C2}] /u, '');
        label.textContent = (isActive ? '\u{1F4C2} ' : '\u{1F4C1} ') + name;
    });
}

async function loadTrees() {
    try {
        const tree = await api(`/api/files/${USERNAME}/tree?max_depth=4`);
        const el = document.getElementById('myTree');
        el.innerHTML = '';
        renderTree(el, tree, USERNAME);
    } catch (e) {
        document.getElementById('myTree').textContent = '加载失败';
    }

    const pubEl = document.getElementById('publicTree');
    if (pubEl) {
        try {
            const tree = await api('/api/files/public/tree?max_depth=3');
            pubEl.innerHTML = '';
            renderTree(pubEl, tree, 'public');
        } catch (e) {
            pubEl.textContent = '加载失败';
        }
    }
}

// ---------------------------------------------------------------------------
// 文件列表（服务端分页 + 排序 + 搜索）
// ---------------------------------------------------------------------------
let filePage = 1;
const FILE_PAGE_SIZE = 100;

/** 构建文件列表 API URL（含分页、排序、搜索参数） */
function _buildFileListUrl(page) {
    const params = new URLSearchParams({
        path: currentPath,
        page: page,
        page_size: FILE_PAGE_SIZE,
        sort_key: sortKey,
        sort_asc: sortAsc,
    });
    if (fileSearchQuery) params.set('search', fileSearchQuery);
    return `/api/files/${currentOwner}/list?${params.toString()}`;
}

async function loadFileList(page = 1) {
    filePage = page;
    const listEl = document.getElementById('fileList');
    listEl.innerHTML = '<div class="loading">加载中...</div>';
    try {
        const data = await api(_buildFileListUrl(page));
        currentFileData = data.items || [];
        fileTotal = data.total || 0;
        renderFileList({
            items: currentFileData,
            total: fileTotal,
            page: data.page || page,
            page_size: data.page_size || FILE_PAGE_SIZE,
        }, currentOwner);
    } catch (e) {
        listEl.innerHTML = `<div class="empty-hint">加载失败：${escHtml(e.message)}</div>`;
    }
}

/** 排序切换 → 回到第1页重新从服务端加载 */
function toggleSort(key) {
    if (sortKey === key) { sortAsc = !sortAsc; } else { sortKey = key; sortAsc = true; }
    document.getElementById('sortArrowName').textContent = sortKey === 'name' ? (sortAsc ? '\u2191' : '\u2193') : '';
    document.getElementById('sortArrowSize').textContent = sortKey === 'size' ? (sortAsc ? '\u2191' : '\u2193') : '';
    loadFileList(1);
}

/** 搜索输入 → 防抖300ms后从服务端加载第1页 */
function filterFileList() {
    clearTimeout(_fileSearchTimer);
    _fileSearchTimer = setTimeout(() => {
        fileSearchQuery = (document.getElementById('fileSearch')?.value || '').trim();
        loadFileList(1);
    }, 300);
}

function renderFileList(data, owner) {
    const listEl = document.getElementById('fileList');
    listEl.innerHTML = '';
    const items = data.items;
    const total = data.total || 0;
    const page = data.page || 1;
    const pageSize = data.page_size || FILE_PAGE_SIZE;
    const totalPages = Math.ceil(total / pageSize) || 1;

    // --- 信息栏：共 N 条，第 X/Y 页 ---
    if (total > 0) {
        const infoBar = document.createElement('div');
        infoBar.className = 'file-info-bar';
        const start = (page - 1) * pageSize + 1;
        const end = Math.min(page * pageSize, total);
        infoBar.textContent = `共 ${total.toLocaleString()} 条，显示 ${start}-${end}，第 ${page}/${totalPages} 页`;
        listEl.appendChild(infoBar);
    }

    if (!items.length) {
        listEl.innerHTML += '<div class="empty-hint">' + (fileSearchQuery ? '未找到匹配文件' : '目录为空') + '</div>';
        return;
    }

    const header = document.createElement('div');
    header.className = 'file-row file-header';
    header.innerHTML = '<span class="f-check-header"></span><span class="f-name">名称</span><span class="f-size">大小</span><span class="f-actions">操作</span>';
    listEl.appendChild(header);

    items.forEach(item => {
        const row = document.createElement('div');
        row.className = 'file-row';

        if (!item.is_dir) {
            const fileKey = owner + ':' + normalizePath(item.rel_path);
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.className = 'f-check';
            cb.checked = selectedFiles.has(fileKey);
            cb.title = '加入检索范围';
            cb.addEventListener('change', () => {
                if (cb.checked) {
                    selectedFiles.add(fileKey);
                } else {
                    selectedFiles.delete(fileKey);
                }
                syncScopeFromAll();
            });
            row.appendChild(cb);
        } else {
            const placeholder = document.createElement('span');
            placeholder.className = 'f-check-placeholder';
            row.appendChild(placeholder);
        }

        const nameSpan = document.createElement('span');
        nameSpan.className = 'f-name';
        if (item.is_dir) {
            nameSpan.innerHTML = `<span class="file-icon">\u{1F4C1}</span> <a href="javascript:void(0)" class="dir-link">${escHtml(item.name)}</a>`;
            nameSpan.querySelector('a').onclick = () => {
                currentPath = item.rel_path;
                fileSearchQuery = '';
                const searchInput = document.getElementById('fileSearch');
                if (searchInput) searchInput.value = '';
                loadFileList();
                updateBreadcrumb();
            };
        } else {
            nameSpan.innerHTML = `<span class="file-icon">\u{1F4C4}</span> <a href="javascript:void(0)" class="file-link">${escHtml(item.name)}</a>`;
            nameSpan.querySelector('a').onclick = () => openPreview(owner, item.rel_path, item.name);
        }
        row.appendChild(nameSpan);

        const sizeSpan = document.createElement('span');
        sizeSpan.className = 'f-size';
        sizeSpan.textContent = item.is_dir ? '-' : formatSize(item.size);
        row.appendChild(sizeSpan);

        const actSpan = document.createElement('span');
        actSpan.className = 'f-actions';
        if (!item.is_dir) {
            const dlBtn = document.createElement('a');
            dlBtn.href = `/api/files/${owner}/download?path=${encodeURIComponent(item.rel_path)}`;
            dlBtn.className = 'act-btn act-download';
            dlBtn.title = '下载';
            dlBtn.textContent = '下载';
            actSpan.appendChild(dlBtn);
        }
        // 非 public 用户不能删除公共知识库中的文件和文件夹
        if (owner === USERNAME) {
            const delBtn = document.createElement('button');
            delBtn.className = 'act-btn act-delete';
            delBtn.textContent = '删除';
            delBtn.onclick = () => confirmDelete(owner, item.rel_path, item.name, item.is_dir);
            actSpan.appendChild(delBtn);
        }
        row.appendChild(actSpan);

        listEl.appendChild(row);
    });

    // --- 智能分页器 ---
    if (totalPages > 1) {
        listEl.appendChild(_buildPager(page, totalPages));
    }
}

/**
 * 构建智能分页器：显示首尾页 + 当前页前后各2页 + 省略号
 * 例如: < 1 2 ... 49 50 [51] 52 53 ... 499 500 >  [跳转]
 */
function _buildPager(current, totalPages) {
    const pager = document.createElement('div');
    pager.className = 'pager';

    // 上一页按钮
    const prevBtn = document.createElement('button');
    prevBtn.className = 'btn btn-sm pager-arrow';
    prevBtn.textContent = '\u276E';
    prevBtn.disabled = current <= 1;
    prevBtn.onclick = () => loadFileList(current - 1);
    pager.appendChild(prevBtn);

    // 计算要显示的页码
    const pages = _calcPagerPages(current, totalPages);
    let lastPage = 0;
    pages.forEach(p => {
        if (lastPage && p - lastPage > 1) {
            // 插入省略号
            const ellipsis = document.createElement('span');
            ellipsis.className = 'pager-ellipsis';
            ellipsis.textContent = '\u2026';
            pager.appendChild(ellipsis);
        }
        const btn = document.createElement('button');
        btn.className = 'btn btn-sm' + (p === current ? ' active' : '');
        btn.textContent = p;
        btn.onclick = () => loadFileList(p);
        pager.appendChild(btn);
        lastPage = p;
    });

    // 下一页按钮
    const nextBtn = document.createElement('button');
    nextBtn.className = 'btn btn-sm pager-arrow';
    nextBtn.textContent = '\u276F';
    nextBtn.disabled = current >= totalPages;
    nextBtn.onclick = () => loadFileList(current + 1);
    pager.appendChild(nextBtn);

    // 跳转输入框（页数较多时显示）
    if (totalPages > 10) {
        const jumpWrap = document.createElement('span');
        jumpWrap.className = 'pager-jump';
        jumpWrap.innerHTML = '<span>跳至</span>';
        const jumpInput = document.createElement('input');
        jumpInput.type = 'number';
        jumpInput.className = 'pager-jump-input';
        jumpInput.min = 1;
        jumpInput.max = totalPages;
        jumpInput.placeholder = current;
        jumpInput.onkeydown = (e) => {
            if (e.key === 'Enter') {
                let p = parseInt(jumpInput.value);
                if (p >= 1 && p <= totalPages) loadFileList(p);
            }
        };
        jumpWrap.appendChild(jumpInput);
        jumpWrap.innerHTML += '<span>页</span>';
        // 跳转按钮
        const goBtn = document.createElement('button');
        goBtn.className = 'btn btn-xs';
        goBtn.textContent = 'GO';
        goBtn.onclick = () => {
            const input = jumpWrap.querySelector('.pager-jump-input');
            let p = parseInt(input.value);
            if (p >= 1 && p <= totalPages) loadFileList(p);
        };
        jumpWrap.appendChild(goBtn);
        pager.appendChild(jumpWrap);
    }

    return pager;
}

/** 计算分页器应该显示哪些页码（去重、排序） */
function _calcPagerPages(current, totalPages) {
    const pages = new Set();
    // 始终显示第1页和最后1页
    pages.add(1);
    pages.add(totalPages);
    // 当前页前后各2页
    for (let i = current - 2; i <= current + 2; i++) {
        if (i >= 1 && i <= totalPages) pages.add(i);
    }
    return Array.from(pages).sort((a, b) => a - b);
}

async function confirmDelete(owner, relPath, name, isDir) {
    // 权限检查：非 public 用户不能删除公共知识库中的文件和文件夹
    if (!IS_PUBLIC && owner === 'public') {
        alert('您没有权限删除公共知识库中的文件');
        return;
    }
    const msg = isDir ? `确认删除文件夹 "${name}" 及其所有内容？` : `确认删除文件 "${name}"？`;
    if (!confirm(msg)) return;
    try {
        await api(`/api/files/${owner}/delete?path=${encodeURIComponent(relPath)}`, { method: 'DELETE' });
        loadFileList(filePage);
        if (isDir) loadTrees();
    } catch (e) {
        alert('删除失败: ' + e.message);
    }
}

/** 从目录树删除文件夹（含递归子目录确认） */
async function confirmTreeDelete(owner, relPath, name, hasChildren) {
    let msg = `确认删除文件夹 "${name}"？`;
    if (hasChildren) {
        msg = `文件夹 "${name}" 包含子目录，将递归删除所有子目录和文件！\n\n确认删除？`;
    }
    if (!confirm(msg)) return;
    try {
        await api(`/api/files/${owner}/delete?path=${encodeURIComponent(relPath)}`, { method: 'DELETE' });
        // 如果删除的是当前浏览的目录或其父目录，回到根目录
        const normCurrent = normalizePath(currentPath);
        const normDeleted = normalizePath(relPath);
        if (normCurrent === normDeleted || normCurrent.startsWith(normDeleted + '/')) {
            currentPath = '';
            updateBreadcrumb();
        }
        loadTrees();
        loadFileList();
    } catch (e) {
        alert('删除失败: ' + e.message);
    }
}

function updateBreadcrumb() {
    const el = document.getElementById('breadcrumb');
    const parts = currentPath ? currentPath.split(/[/\\]/).filter(Boolean) : [];
    let html = `<a href="javascript:void(0)" onclick="fileSearchQuery='';document.getElementById('fileSearch').value='';currentPath='';loadFileList();updateBreadcrumb()">${currentOwner}</a>`;
    let acc = '';
    parts.forEach(p => {
        acc += (acc ? '/' : '') + p;
        const path = acc;
        html += ` / <a href="javascript:void(0)" onclick="fileSearchQuery='';document.getElementById('fileSearch').value='';currentPath='${path}';loadFileList();updateBreadcrumb()">${escHtml(p)}</a>`;
    });
    el.innerHTML = html;
}

// ---------------------------------------------------------------------------
// 文件预览
// ---------------------------------------------------------------------------
async function openPreview(owner, relPath, name) {
    const overlay = document.getElementById('previewOverlay');
    const titleEl = document.getElementById('previewTitle');
    const contentEl = document.getElementById('previewContent');
    const dlBtn = document.getElementById('previewDownloadBtn');

    titleEl.textContent = name;
    contentEl.textContent = '加载中...';
    overlay.style.display = 'flex';
    dlBtn.onclick = () => { window.open(`/api/files/${owner}/download?path=${encodeURIComponent(relPath)}`); };

    try {
        const data = await api(`/api/files/${owner}/preview?path=${encodeURIComponent(relPath)}`);
        if (data.type === 'text') {
            contentEl.textContent = data.content;
        } else {
            contentEl.textContent = `二进制文件\n类型：${data.mime}\n大小：${formatSize(data.size)}\n\n请下载后查看`;
        }
    } catch (e) {
        contentEl.textContent = '预览失败：' + e.message;
    }
}

function closePreview() {
    document.getElementById('previewOverlay').style.display = 'none';
}

// ---------------------------------------------------------------------------
// 上传
// ---------------------------------------------------------------------------
function showUploadDialog() {
    document.getElementById('uploadTarget').textContent = currentOwner + '/' + currentPath;
    document.getElementById('uploadFileInput').value = '';
    document.getElementById('uploadDialog').showModal();
}

async function doUpload() {
    const files = document.getElementById('uploadFileInput').files;
    if (!files.length) return;
    for (const file of files) {
        const form = new FormData();
        form.append('file', file);
        await fetch(`/api/files/${currentOwner}/upload?path=${encodeURIComponent(currentPath)}`, { method: 'POST', body: form });
    }
    document.getElementById('uploadDialog').close();
    loadFileList();
}

document.getElementById('fileInput')?.addEventListener('change', async function () {
    // Bug1 fix: 非 public 用户不能向公共知识库上传文件
    if (isViewingPublicAsNonPublic()) {
        alert('您没有权限在公共知识库中上传文件');
        this.value = '';
        return;
    }
    for (const file of this.files) {
        const form = new FormData();
        form.append('file', file);
        await fetch(`/api/files/${currentOwner}/upload?path=${encodeURIComponent(currentPath)}`, { method: 'POST', body: form });
    }
    this.value = '';
    loadFileList();
});

// ---------------------------------------------------------------------------
// 新建目录
// ---------------------------------------------------------------------------
function showMkdirDialog() {
    // Bug1 fix: 非 public 用户不能在公共知识库中创建文件夹
    if (isViewingPublicAsNonPublic()) {
        alert('您没有权限在公共知识库中创建文件夹');
        return;
    }
    document.getElementById('mkdirTarget').textContent = currentOwner + '/' + currentPath;
    document.getElementById('mkdirName').value = '';
    document.getElementById('mkdirDialog').showModal();
}

async function doMkdir() {
    const name = document.getElementById('mkdirName').value.trim();
    if (!name) return;
    await api(`/api/files/${currentOwner}/mkdir?path=${encodeURIComponent(currentPath)}`, {
        method: 'POST',
        body: JSON.stringify({ name }),
    });
    document.getElementById('mkdirDialog').close();
    loadFileList();
    loadTrees();
}

// ---------------------------------------------------------------------------
// 检索范围（从树勾选实时同步）
// ---------------------------------------------------------------------------
function syncScopeFromTree() {
    syncScopeFromAll();
}

/** 统一同步检索范围：目录树勾选 + 文件选中 */
// Scope data lives in memory, not in DOM checkboxes
const scopeItems = [];  // [{type, owner, path, display}]

function syncScopeFromAll() {
    scopeItems.length = 0;

    document.querySelectorAll('.tree-check:checked').forEach(cb => {
        const owner = cb.dataset.owner;
        const rawPath = cb.dataset.path || '';
        const nPath = normalizePath(rawPath);
        scopeItems.push({
            type: 'dir', owner, path: nPath,
            display: normalizePath(owner + '/' + (nPath || '')),
        });
    });

    selectedFiles.forEach(fileKey => {
        const [owner, ...rest] = fileKey.split(':');
        const filePath = normalizePath(rest.join(':'));
        scopeItems.push({
            type: 'file', owner, path: filePath,
            display: normalizePath(owner + '/' + filePath),
        });
    });

    const scopeEl = document.getElementById('scopeChecks');
    if (!scopeItems.length) {
        scopeEl.innerHTML = '<span class="scope-empty">\u8bf7\u5728\u5de6\u4fa7\u76ee\u5f55\u6811\u52fe\u9009\u76ee\u5f55\u6216\u5728\u6587\u4ef6\u5217\u8868\u4e2d\u9009\u62e9\u6587\u4ef6</span>';
        return;
    }
    scopeEl.innerHTML = scopeItems.map(item => {
        const cls = item.type === 'file' ? 'scope-file' : 'scope-dir';
        return `<span class="scope-tag ${cls}">${escHtml(item.display)}</span>`;
    }).join('');
}

function getSearchPaths() {
    const paths = scopeItems.map(item =>
        normalizePath(DOCS_ROOT + '/' + item.owner + '/' + item.path)
    );
    return [...new Set(paths)];
}

// ---------------------------------------------------------------------------
// 检索（通过 WebSocket 代理连接 sirchmunk Docker）
// ---------------------------------------------------------------------------
let _searchWs = null;

function _buildWsUrl() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${location.host}/api/search/ws`;
}

function doSearch() {
    const query = document.getElementById('searchQuery').value.trim();
    if (!query) return;

    const mode = document.getElementById('searchMode').value;
    const paths = getSearchPaths();
    if (!paths.length) { alert('请先在左侧目录树勾选检索范围'); return; }

    // 关闭上一次未结束的连接
    if (_searchWs && _searchWs.readyState <= WebSocket.OPEN) {
        _searchWs.close();
    }

    const resultsEl = document.getElementById('searchResults');
    const searchBtn = document.getElementById('searchBtn');
    searchBtn.disabled = true;

    // 创建 UI 容器
    resultsEl.innerHTML = '';
    const logArea = document.createElement('div');
    logArea.className = 'search-logs';
    resultsEl.appendChild(logArea);
    const resultArea = document.createElement('div');
    resultArea.className = 'search-result-content';
    resultsEl.appendChild(resultArea);

    // 流式日志状态
    let streamingSpan = null;
    // stream 类型累积的原文（用于实时预览）
    let streamBuffer = '';
    // 出处文件信息（由后端从 search_log 提取）
    let pendingSourceFiles = null;

    const appendLog = (level, message, isStreaming) => {
        if (isStreaming) {
            if (!streamingSpan) {
                streamingSpan = document.createElement('span');
                streamingSpan.className = 'log-line log-' + (level || 'info');
                logArea.appendChild(streamingSpan);
            }
            streamingSpan.textContent += message;
        } else {
            streamingSpan = null;
            const line = document.createElement('div');
            line.className = 'log-line log-' + (level || 'info');
            line.textContent = message;
            logArea.appendChild(line);
        }
        logArea.scrollTop = logArea.scrollHeight;
    };

    const finishSearch = () => {
        searchBtn.disabled = false;
    };

    // 连接
    const ws = new WebSocket(_buildWsUrl());
    _searchWs = ws;

    ws.onopen = () => {
        appendLog('info', '✅ 已连接搜索服务，正在发送查询...', false);
        ws.send(JSON.stringify({
            type: 'chat',
            message: query,
            kb_name: paths.join(','),
            enable_rag: true,
            search_mode: mode,
        }));
    };

    ws.onmessage = (event) => {
        const raw = event.data;

        // 忽略非 JSON 行（如 "[role=assistant] ..." 的原始流）
        let msg;
        try { msg = JSON.parse(raw); } catch { return; }

        const type = msg.type || '';

        switch (type) {

        // ------ 会话建立 ------
        case 'session':
            appendLog('info', `会话已创建  (${msg.session_id || ''})`, false);
            break;

        // ------ 状态变更（searching / generating / …） ------
        case 'status': {
            const stageIcons = {
                searching: '🔍', generating: '💬', analyzing: '🧠',
                processing: '⚙️', indexing: '📚', complete: '✅',
            };
            const icon = stageIcons[msg.stage] || '▶️';
            appendLog('info', `${icon} ${msg.message || msg.stage || ''}`, false);
            break;
        }

        // ------ 搜索过程日志 ------
        case 'search_log':
        case 'log':
            appendLog(msg.level || 'info', msg.message || '', !!msg.is_streaming);
            break;

        // ------ LLM 流式输出（一个词一个词推送） ------
        case 'stream':
            streamBuffer += (msg.content || '');
            // 实时预览区：轻量级 markdown 渲染
            resultArea.innerHTML =
                '<div class="result-summary result-streaming">' +
                markdownToHtml(streamBuffer) +
                '<span class="stream-cursor"></span></div>';
            // 结果区也跟着滚动
            resultsEl.scrollTop = resultsEl.scrollHeight;
            break;

        // ------ 出处文件（由代理层从 search_log 提取） ------
        case 'source_files':
            pendingSourceFiles = msg.files || [];
            break;

        // ------ 最终完整结果 ------
        case 'result': {
            streamBuffer = ''; // 清空流式缓冲
            const content = msg.content ?? msg.results ?? '';
            let html = '<div class="result-summary result-final">' +
                renderResultContent(content) + '</div>';
            if (pendingSourceFiles && pendingSourceFiles.length) {
                html += renderSourceFiles(pendingSourceFiles);
            }
            resultArea.innerHTML = html;
            appendLog('success', '✅ 检索完成', false);
            finishSearch();
            break;
        }

        // ------ chat_response / response（兼容旧协议） ------
        case 'chat_response':
        case 'response': {
            const c = msg.content || msg.message || '';
            resultArea.innerHTML =
                '<div class="result-summary result-final">' +
                renderResultContent(c) + '</div>';
            finishSearch();
            break;
        }

        // ------ 搜索完成信号 ------
        case 'chat_complete':
        case 'complete':
        case 'done':
            if (!resultArea.querySelector('.result-final')) {
                appendLog('success', '✅ 检索完成', false);
            }
            finishSearch();
            break;

        // ------ 错误 ------
        case 'error':
            appendLog('error', msg.message || msg.error || '未知错误', false);
            resultArea.innerHTML =
                `<div class="search-error">错误：${escHtml(msg.message || msg.error || '未知')}</div>`;
            finishSearch();
            break;

        // ------ 其他未知类型：在日志区显示以便调试 ------
        default:
            appendLog('debug', `[${type}] ${JSON.stringify(msg).substring(0, 200)}`, false);
            break;
        }
    };

    ws.onerror = () => {
        appendLog('error', '❌ WebSocket 连接异常', false);
        finishSearch();
    };

    ws.onclose = (event) => {
        if (searchBtn.disabled) {
            appendLog('info', `连接已关闭 (code: ${event.code})`, false);
            finishSearch();
        }
    };
}

// ---------------------------------------------------------------------------
// 文件名匹配结果 → 美化卡片
// ---------------------------------------------------------------------------

/**
 * 尝试将内容解析为文件名匹配结果数组。
 * 支持标准 JSON 和 Python repr 格式（单引号）。
 * 返回解析后的数组，如果不是则返回 null。
 */
function tryParseFileMatchResults(content) {
    if (!content || typeof content !== 'string') return null;
    const trimmed = content.trim();
    if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return null;
    let arr = null;
    try {
        arr = JSON.parse(trimmed);
    } catch {
        try {
            const fixed = trimmed.replace(/'/g, '"');
            arr = JSON.parse(fixed);
        } catch { return null; }
    }
    if (!Array.isArray(arr) || arr.length === 0) return null;
    const first = arr[0];
    if (first && (first.filename || first.path) && ('match_score' in first || 'type' in first)) {
        return arr;
    }
    return null;
}

function scoreToHtml(score) {
    const pct = Math.round((score || 0) * 100);
    let cls = 'score-low';
    if (pct >= 80) cls = 'score-high';
    else if (pct >= 50) cls = 'score-mid';
    return '<span class="match-score ' + cls + '">' + pct + '%</span>';
}

function matchTypeLabel(type) {
    const map = {
        'filename_match': '文件名匹配',
        'content_match': '内容匹配',
        'semantic_match': '语义匹配',
        'keyword_match': '关键词匹配',
        'full_text': '全文匹配',
    };
    return map[type] || type || '匹配';
}

function extractDir(fullPath) {
    if (!fullPath) return '';
    const parts = fullPath.replace(/\\/g, '/').split('/');
    parts.pop();
    return parts.join('/');
}

function fileExtIcon(filename) {
    if (!filename) return '📄';
    const ext = filename.split('.').pop().toLowerCase();
    const icons = {
        'pdf': '📕', 'doc': '📘', 'docx': '📘', 'xls': '📗', 'xlsx': '📗',
        'ppt': '📙', 'pptx': '📙', 'txt': '📝', 'md': '📝', 'csv': '📊',
        'json': '📋', 'xml': '📋', 'html': '🌐', 'py': '🐍', 'js': '📜',
        'java': '☕', 'sh': '⚡', 'sql': '🗃️', 'zip': '📦', 'rar': '📦',
        'jpg': '🖼️', 'jpeg': '🖼️', 'png': '🖼️', 'gif': '🖼️', 'svg': '🖼️',
        'mp3': '🎵', 'mp4': '🎬', 'log': '📋',
    };
    return icons[ext] || '📄';
}

function renderFileMatchResults(results) {
    const count = results.length;
    let html = '<div class="file-match-header">' +
        '<span class="file-match-icon">🔍</span>' +
        '<span>找到 <strong>' + count + '</strong> 个匹配文件</span>' +
        '</div>';
    html += '<div class="file-match-list">';
    results.forEach(function(item) {
        const filename = escHtml(item.filename || '未知文件');
        const fullPath = escHtml(item.path || '');
        const dir = escHtml(extractDir(item.path));
        const score = scoreToHtml(item.match_score);
        const typeLabel = escHtml(matchTypeLabel(item.type));
        const pattern = item.matched_pattern
            ? '<span class="match-pattern" title="匹配模式">' + escHtml(item.matched_pattern) + '</span>'
            : '';
        const icon = fileExtIcon(item.filename);
        html += '<div class="file-match-card">' +
            '<div class="file-match-card-left">' +
                '<span class="file-match-file-icon">' + icon + '</span>' +
            '</div>' +
            '<div class="file-match-card-body">' +
                '<div class="file-match-filename">' + filename + '</div>' +
                '<div class="file-match-path" title="' + fullPath + '">' + dir + '</div>' +
                '<div class="file-match-meta">' +
                    '<span class="match-type-badge">' + typeLabel + '</span>' +
                    pattern +
                '</div>' +
            '</div>' +
            '<div class="file-match-card-right">' +
                score +
            '</div>' +
        '</div>';
    });
    html += '</div>';
    return html;
}

function renderResultContent(content) {
    // content 可能是字符串，也可能直接就是数组对象
    if (Array.isArray(content) && content.length > 0) {
        const first = content[0];
        if (first && (first.filename || first.path) && ('match_score' in first || 'type' in first)) {
            return renderFileMatchResults(content);
        }
    }
    if (typeof content !== 'string') {
        content = JSON.stringify(content, null, 2);
    }
    const matchResults = tryParseFileMatchResults(content);
    if (matchResults) {
        return renderFileMatchResults(matchResults);
    }
    return markdownToHtml(content);
}

// ---------------------------------------------------------------------------
// 出处文件卡片（点击可预览）
// ---------------------------------------------------------------------------
function renderSourceFiles(files) {
    if (!files || !files.length) return '';
    let html = '<div class="source-files-section">';
    html += '<div class="source-files-header">\uD83D\uDCCE 引用来源</div>';
    html += '<div class="source-files-list">';
    files.forEach(f => {
        const icon = fileExtIcon(f.filename);
        const name = escHtml(f.filename);
        // local_path 格式如 "public/中商产业消息/48947.txt"
        // 拆出 owner 和 rel_path 用于调用 openPreview
        const lp = (f.local_path || '').replace(/\\/g, '/');
        const parts = lp.split('/');
        const owner = parts[0] || '';
        const relPath = parts.slice(1).join('/');
        const dir = escHtml(parts.slice(0, -1).join('/'));

        // onclick 调用已有的 openPreview
        const onclick = owner && relPath
            ? `openPreview('${escHtml(owner)}', '${escHtml(relPath)}', '${name}')`
            : '';
        const clickable = onclick ? ' source-file-clickable' : '';

        html += '<div class="source-file-card' + clickable + '"' +
            (onclick ? ' onclick="' + onclick + '"' : '') + '>' +
            '<span class="source-file-icon">' + icon + '</span>' +
            '<div class="source-file-info">' +
                '<div class="source-file-name">' + name + '</div>' +
                (dir ? '<div class="source-file-path">' + dir + '</div>' : '') +
            '</div>' +
        '</div>';
    });
    html += '</div></div>';
    return html;
}

// ---------------------------------------------------------------------------
// Markdown → HTML（轻量级，支持标题/粗体/行内代码/代码块/列表/分割线）
// ---------------------------------------------------------------------------
function markdownToHtml(md) {
    if (!md) return '';
    // 先对整体做处理，保护代码块
    let html = '';
    const parts = md.split(/(```[\s\S]*?```)/g);
    for (const part of parts) {
        if (part.startsWith('```')) {
            // 代码块
            const match = part.match(/^```(\w*)\n?([\s\S]*?)```$/);
            const lang = match ? match[1] : '';
            const code = match ? match[2] : part.slice(3, -3);
            html += `<pre class="md-codeblock"><code class="lang-${escHtml(lang)}">${escHtml(code)}</code></pre>`;
        } else {
            html += _mdInlineBlock(part);
        }
    }
    return html;
}

function _mdInlineBlock(text) {
    // 按行处理
    return text.split('\n').map(line => {
        // 标题
        const hMatch = line.match(/^(#{1,6})\s+(.*)/);
        if (hMatch) {
            const lvl = hMatch[1].length;
            return `<h${lvl} class="md-h">${_mdInline(hMatch[2])}</h${lvl}>`;
        }
        // 分割线
        if (/^\s*[-*_]{3,}\s*$/.test(line)) return '<hr class="md-hr">';
        // 无序列表
        const ulMatch = line.match(/^\s*[-*+]\s+(.*)/);
        if (ulMatch) return `<div class="md-li">• ${_mdInline(ulMatch[1])}</div>`;
        // 有序列表
        const olMatch = line.match(/^\s*(\d+)\.\s+(.*)/);
        if (olMatch) return `<div class="md-li">${olMatch[1]}. ${_mdInline(olMatch[2])}</div>`;
        // 空行
        if (line.trim() === '') return '<br>';
        // 普通段落
        return `<p class="md-p">${_mdInline(line)}</p>`;
    }).join('');
}

function _mdInline(s) {
    return escHtml(s)
        .replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')
        .replace(/\*(.*?)\*/g, '<em>$1</em>')
        .replace(/`([^`]+)`/g, '<code class="md-code">$1</code>')
        .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
}

// ---------------------------------------------------------------------------
// 数据库导入（仅 public 用户）
// ---------------------------------------------------------------------------
function showDbImport() {
    document.getElementById('dbStep2').style.display = 'none';
    document.getElementById('dbStep3').style.display = 'none';
    document.getElementById('dbPreviewArea').style.display = 'none';
    // 重置字段区域，避免残留
    document.getElementById('dbFieldChecks').innerHTML = '';
    document.getElementById('dbTotalHint').textContent = '';
    // 重置进度条
    _dbResetProgress();
    _dbFieldOrder = [];
    _dbFieldsLoading = false;
    document.getElementById('dbImportDialog').showModal();
}

async function dbLoadTables() {
    const data = await api('/api/db-import/tables', { method: 'POST', body: JSON.stringify(_dbConnBody()) });
    const sel = document.getElementById('dbTable');
    sel.innerHTML = data.tables.map(t => `<option value="${t}">${t}</option>`).join('');
    document.getElementById('dbStep2').style.display = 'block';
    dbLoadFields();
}

// 记录字段勾选顺序
let _dbFieldOrder = [];
let _dbFieldsLoading = false;

// 默认勾选的字段名
const _DB_DEFAULT_CHECKED = new Set([
    'url', 'title', 'subtitle', 'description', 'author',
    'category', 'publish_time', 'content',
]);

async function dbLoadFields() {
    // 防止快速切换表时多次并发请求导致重影
    if (_dbFieldsLoading) return;
    _dbFieldsLoading = true;

    try {
        const table = document.getElementById('dbTable').value;
        const data = await api('/api/db-import/fields', {
            method: 'POST',
            body: JSON.stringify({ ..._dbConnBody(), table }),
        });

        // 如果在请求期间用户又切换了表，丢弃本次结果
        if (document.getElementById('dbTable').value !== table) return;

        document.getElementById('dbIdField').innerHTML = data.fields.map(f => `<option value="${f}">${f}</option>`).join('');

        // 根据默认列表确定哪些字段勾选
        _dbFieldOrder = [];
        const checkedFields = data.fields.filter(f => _DB_DEFAULT_CHECKED.has(f.toLowerCase()));
        // 如果没有任何默认字段匹配，则勾选所有非 id 字段
        const shouldCheck = (f) => {
            if (checkedFields.length > 0) return _DB_DEFAULT_CHECKED.has(f.toLowerCase());
            return f.toLowerCase() !== 'id';
        };

        // 按默认顺序初始化 _dbFieldOrder
        data.fields.forEach(f => { if (shouldCheck(f)) _dbFieldOrder.push(f); });

        // 先清空再渲染，防止重影
        const container = document.getElementById('dbFieldChecks');
        container.innerHTML = '';

        data.fields.forEach(f => {
            const isChecked = shouldCheck(f);
            const item = document.createElement('label');
            item.className = 'field-check-item' + (isChecked ? ' checked' : '');

            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.value = f;
            cb.checked = isChecked;
            cb.addEventListener('change', () => {
                if (cb.checked) {
                    _dbFieldOrder.push(f);
                    item.classList.add('checked');
                } else {
                    _dbFieldOrder = _dbFieldOrder.filter(x => x !== f);
                    item.classList.remove('checked');
                }
                _updateFieldOrderBadges();
            });
            item.appendChild(cb);

            const nameSpan = document.createElement('span');
            nameSpan.className = 'field-name';
            nameSpan.textContent = f;
            item.appendChild(nameSpan);

            const badge = document.createElement('span');
            badge.className = 'field-order-badge' + (!isChecked ? ' hidden' : '');
            item.appendChild(badge);

            container.appendChild(item);
        });

        _updateFieldOrderBadges();
        document.getElementById('dbStep3').style.display = 'flex';
        document.getElementById('dbPreviewArea').style.display = 'flex';
    } finally {
        _dbFieldsLoading = false;
    }
}

function _updateFieldOrderBadges() {
    const container = document.getElementById('dbFieldChecks');
    const items = container.querySelectorAll('.field-check-item');
    items.forEach(item => {
        const cb = item.querySelector('input[type=checkbox]');
        const badge = item.querySelector('.field-order-badge');
        if (cb.checked) {
            const idx = _dbFieldOrder.indexOf(cb.value);
            badge.textContent = idx + 1;
            badge.classList.remove('hidden');
        } else {
            badge.classList.add('hidden');
        }
    });
    const hint = document.getElementById('dbFieldOrderHint');
    if (hint) hint.textContent = `已选 ${_dbFieldOrder.length} 个字段`;
}

async function dbPreview() {
    const previewEl = document.getElementById('dbPreviewContent');
    const totalHint = document.getElementById('dbTotalHint');
    previewEl.textContent = '加载中...';
    totalHint.textContent = '';
    document.getElementById('dbPreviewArea').style.display = 'flex';
    try {
        const data = await api('/api/db-import/preview', { method: 'POST', body: JSON.stringify({
            ..._dbConnBody(), table: document.getElementById('dbTable').value,
            id_field: document.getElementById('dbIdField').value, fields: _dbSelectedFields(), limit: 1,
            where_clause: _dbWhereClause(),
        })});
        const total = data.total_rows || '?';
        totalHint.textContent = `共 ${total} 条记录`;
        previewEl.textContent = data.previews.map(p => `--- ${p.filename} ---\n${p.content}`).join('\n\n');
    } catch (e) {
        previewEl.textContent = '预览失败：' + e.message;
    }
}

/** 获取最终导入目录：用户填写的目录 或 默认使用表名 */
function _dbTargetDir() {
    const input = document.getElementById('dbTargetDir').value.trim();
    if (input) return input;
    // 默认用当前选中的表名
    return document.getElementById('dbTable').value || 'imported';
}

// ---------------------------------------------------------------------------
// 进度条控制
// ---------------------------------------------------------------------------
function _dbResetProgress() {
    const wrap = document.getElementById('dbProgressWrap');
    const fill = document.getElementById('dbProgressFill');
    const text = document.getElementById('dbProgressText');
    if (wrap) wrap.style.display = 'none';
    if (fill) { fill.style.width = '0%'; fill.classList.remove('done'); }
    if (text) { text.textContent = '0%'; text.classList.remove('done'); }
}

function _dbUpdateProgress(created, total) {
    const wrap = document.getElementById('dbProgressWrap');
    const fill = document.getElementById('dbProgressFill');
    const text = document.getElementById('dbProgressText');
    wrap.style.display = 'flex';
    const pct = total > 0 ? Math.round(created / total * 100) : 0;
    fill.style.width = pct + '%';
    text.textContent = `${created} / ${total}  (${pct}%)`;
}

function _dbFinishProgress(created, total) {
    const fill = document.getElementById('dbProgressFill');
    const text = document.getElementById('dbProgressText');
    fill.style.width = '100%';
    fill.classList.add('done');
    text.textContent = `完成！共 ${created} 个文件`;
    text.classList.add('done');
}

async function dbExecute() {
    const targetDir = _dbTargetDir();

    // 先检测目标目录是否已存在文件
    try {
        const check = await api('/api/db-import/check-dir', {
            method: 'POST',
            body: JSON.stringify({ target_dir: targetDir }),
        });
        if (check.exists && check.file_count > 0) {
            if (!confirm(`目录 public/${targetDir} 已存在，包含 ${check.file_count} 个文件。\n继续导入将覆盖同名文件，确认吗？`)) return;
        } else {
            if (!confirm(`确认导入到 public/${targetDir}？`)) return;
        }
    } catch (e) {
        if (!confirm(`确认导入到 public/${targetDir}？`)) return;
    }

    // 显示进度条，禁用按钮
    _dbResetProgress();
    document.getElementById('dbProgressWrap').style.display = 'flex';
    const executeBtn = document.querySelector('.db-action-right .btn:last-child');
    if (executeBtn) executeBtn.disabled = true;

    try {
        const resp = await fetch('/api/db-import/execute', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                ..._dbConnBody(), table: document.getElementById('dbTable').value,
                id_field: document.getElementById('dbIdField').value, fields: _dbSelectedFields(),
                target_dir: targetDir, where_clause: _dbWhereClause(),
            }),
        });

        if (!resp.ok) {
            const errText = await resp.text();
            throw new Error(errText);
        }

        // 读取 SSE 流
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let lastCreated = 0;

        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });

            // 解析 SSE 行: "data: {...}\n\n"
            const lines = buffer.split('\n\n');
            buffer = lines.pop() || ''; // 最后一段可能不完整

            for (const block of lines) {
                const line = block.trim();
                if (!line.startsWith('data: ')) continue;
                try {
                    const msg = JSON.parse(line.slice(6));
                    if (msg.type === 'progress') {
                        _dbUpdateProgress(msg.created, msg.total);
                        lastCreated = msg.created;
                    } else if (msg.type === 'done') {
                        _dbFinishProgress(msg.created, msg.total);
                        lastCreated = msg.created;
                    }
                } catch { /* ignore parse errors */ }
            }
        }

        // 3秒后自动关闭对话框
        setTimeout(() => {
            document.getElementById('dbImportDialog').close();
            _dbResetProgress();
            loadTrees();
            loadFileList();
        }, 1500);

    } catch (e) {
        _dbResetProgress();
        alert('导入失败: ' + e.message);
    } finally {
        if (executeBtn) executeBtn.disabled = false;
    }
}

function _dbConnBody() {
    return {
        host: document.getElementById('dbHost').value,
        port: parseInt(document.getElementById('dbPort').value) || 0,
        user: document.getElementById('dbUser').value,
        password: document.getElementById('dbPass').value,
        db_name: document.getElementById('dbName').value,
    };
}

function _dbSelectedFields() {
    // 按勾选顺序返回字段
    return _dbFieldOrder.filter(f => {
        const cb = document.querySelector(`#dbFieldChecks input[value="${f}"]`);
        return cb && cb.checked;
    });
}

function _dbWhereClause() {
    const el = document.getElementById('dbWhereClause');
    return el ? el.value.trim() : '';
}

// ---------------------------------------------------------------------------
// 初始化
// ---------------------------------------------------------------------------
if (APP) {
    loadTrees();
    updateBreadcrumb();
}
