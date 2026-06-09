#!/usr/bin/env node

const { program } = require('commander');
const fs = require('fs');
const path = require('path');
const { execSync, execFileSync } = require('child_process');
const os = require('os');

// Configuration
const BYTES_PER_GB = 1024 * 1024 * 1024;
const BYTES_PER_MB = 1024 * 1024;

// Utility functions
function formatBytes(bytes) {
  if (bytes === 0) return '0 Bytes';
  const k = 1024;
  const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

function getDiskUsage() {
  try {
    // Use -k (1K blocks) for raw numbers so we can compute used = total - available.
    // df -h "Used" is per-APFS-volume and is misleadingly small; Capacity% uses the
    // full container, so deriving used from total-available is the accurate figure.
    const output = execSync('df -k /').toString();
    const lines = output.split('\n');
    if (lines.length > 1) {
      const parts = lines[1].split(/\s+/);
      const totalBytes = parseInt(parts[1]) * 1024;
      const availBytes = parseInt(parts[3]) * 1024;
      const usedBytes  = totalBytes - availBytes;
      const usedPercent = Math.round((usedBytes / totalBytes) * 100);
      return {
        filesystem: parts[0],
        totalBytes,
        usedBytes,
        availBytes,
        size: formatBytes(totalBytes),
        used: formatBytes(usedBytes),
        available: formatBytes(availBytes),
        usedPercent,
        mountPoint: parts[8] || '/'
      };
    }
  } catch (error) {
    console.error('Error getting disk usage:', error.message);
  }
  return null;
}

function scanDirectory(dir, minSize = 0, olderThanDays = 0, maxDepth = 10, includeHidden = false, currentDepth = 0) {
  const files = [];

  if (currentDepth > maxDepth) return files;

  try {
    const items = fs.readdirSync(dir);

    for (const item of items) {
      if (!includeHidden && item.startsWith('.')) continue;

      try {
        const fullPath = path.join(dir, item);
        const stats = fs.lstatSync(fullPath);

        if (stats.isSymbolicLink()) continue;

        const ageInDays = (Date.now() - stats.mtime.getTime()) / (1000 * 60 * 60 * 24);

        // Use allocated blocks (actual disk usage) to avoid inflated sizes from sparse files
        const diskSize = stats.blocks != null ? stats.blocks * 512 : stats.size;

        if (stats.isFile() && diskSize >= minSize && ageInDays >= olderThanDays) {
          files.push({
            path: fullPath,
            size: diskSize,
            logicalSize: stats.size,
            modified: stats.mtime,
            accessed: stats.atime,
            ageInDays: Math.floor(ageInDays),
            type: path.extname(fullPath).toLowerCase() || 'no extension'
          });
        } else if (stats.isDirectory()) {
          const subFiles = scanDirectory(fullPath, minSize, olderThanDays, maxDepth, includeHidden, currentDepth + 1);
          files.push(...subFiles);
        }
      } catch (err) {
        continue;
      }
    }
  } catch (error) {
    // Skip directories we can't access
  }

  return files;
}

function findLargeFiles(directory, minSizeMB = 100, olderThanMonths = 0, limit = 100, maxDepth = 10, includeHidden = false) {
  console.log(`Scanning ${directory}...`);
  console.log(`Looking for files larger than ${minSizeMB}MB`);
  if (olderThanMonths > 0) console.log(`Filtering files older than ${olderThanMonths} months`);
  if (includeHidden) console.log('Including hidden directories');

  const minSizeBytes = minSizeMB * BYTES_PER_MB;
  const olderThanDays = olderThanMonths * 30;

  const files = scanDirectory(directory, minSizeBytes, olderThanDays, maxDepth, includeHidden);

  files.sort((a, b) => b.size - a.size);

  return files.slice(0, limit);
}

function analyzeFileTypes(files) {
  const typeStats = {};
  
  files.forEach(file => {
    const ext = file.type;
    if (!typeStats[ext]) {
      typeStats[ext] = {
        count: 0,
        totalSize: 0,
        files: []
      };
    }
    typeStats[ext].count++;
    typeStats[ext].totalSize += file.size;
    typeStats[ext].files.push(file);
  });
  
  // Convert to array and sort by total size
  return Object.entries(typeStats)
    .map(([type, stats]) => ({
      type,
      count: stats.count,
      totalSize: stats.totalSize,
      files: stats.files
    }))
    .sort((a, b) => b.totalSize - a.totalSize);
}

function generateDeleteScript(files, olderThanMonths) {
  let script = '#!/bin/bash\n\n';
  script += '# Disk Cleanup Script\n';
  script += `# Generated on: ${new Date().toISOString()}\n`;
  script += `# Files older than: ${olderThanMonths} months\n\n`;
  script += 'echo "⚠️  WARNING: This will delete the following files:"\n';
  script += `echo "Total files: ${files.length}"\n`;
  script += `echo "Total space to free: ${formatBytes(files.reduce((sum, f) => sum + f.size, 0))}"\n`;
  script += 'echo ""\n';
  script += 'read -p "Are you sure you want to continue? (yes/no): " confirmation\n\n';
  script += 'if [ "$confirmation" != "yes" ]; then\n';
  script += '    echo "❌ Cleanup cancelled."\n';
  script += '    exit 0\n';
  script += 'fi\n\n';
  script += 'echo "🗑️  Starting cleanup..."\n';
  script += 'deleted_count=0\n';
  script += 'deleted_size=0\n\n';
  
  files.forEach((file, index) => {
    script += `# File ${index + 1}: ${path.basename(file.path)} (${formatBytes(file.size)})\n`;
    script += `if [ -f "${file.path}" ]; then\n`;
    script += `    file_size=$(stat -f%z "${file.path}")\n`;
    script += `    rm -f "${file.path}"\n`;
    script += `    if [ $? -eq 0 ]; then\n`;
    script += `        echo "✅ Deleted: ${file.path}"\n`;
    script += `        deleted_count=$((deleted_count + 1))\n`;
    script += `        deleted_size=$((deleted_size + file_size))\n`;
    script += `    else\n`;
    script += `        echo "❌ Failed to delete: ${file.path}"\n`;
    script += `    fi\n`;
    script += `fi\n\n`;
  });
  
  script += 'echo ""\n';
  script += 'echo "✨ Cleanup complete!"\n';
  script += 'echo "Files deleted: $deleted_count"\n';
  script += 'echo "Space freed: $(( deleted_size / 1048576 )) MB"\n';
  
  return script;
}

function generateCSVReport(files, diskUsage, fileTypes) {
  let csv = 'Disk Storage Report\n\n';
  csv += 'DISK USAGE SUMMARY\n';
  csv += 'Metric,Value\n';
  csv += `Total Size,${diskUsage.size}\n`;
  csv += `Used Space,${diskUsage.used}\n`;
  csv += `Available Space,${diskUsage.available}\n`;
  csv += `Used Percentage,${diskUsage.usedPercent}%\n\n`;
  
  csv += 'FILE TYPE STATISTICS\n';
  csv += 'Extension,Count,Total Size,Percentage\n';
  const totalSize = files.reduce((sum, f) => sum + f.size, 0);
  fileTypes.forEach(ft => {
    const percentage = ((ft.totalSize / totalSize) * 100).toFixed(2);
    csv += `${ft.type},${ft.count},${formatBytes(ft.totalSize)},${percentage}%\n`;
  });
  
  csv += '\nLARGE FILES\n';
  csv += 'Path,Disk Size,Logical Size,Modified Date,Age (days),Type\n';
  files.forEach(file => {
    const modifiedDate = file.modified.toISOString().split('T')[0];
    csv += `"${file.path}",${formatBytes(file.size)},${formatBytes(file.logicalSize)},${modifiedDate},${file.ageInDays},${file.type}\n`;
  });
  
  return csv;
}

function generateHTMLReport(files, diskUsage, fileTypes, olderThanMonths, scanPath) {
  const totalSize = files.reduce((sum, f) => sum + f.size, 0);
  const deleteScript = generateDeleteScript(files, olderThanMonths);
  
  // Prepare data for charts
  const topFileTypes = fileTypes.slice(0, 10);
  const fileTypeLabels = topFileTypes.map(ft => ft.type || 'no extension');
  const fileTypeData = topFileTypes.map(ft => (ft.totalSize / BYTES_PER_GB).toFixed(2));
  const fileTypeCounts = topFileTypes.map(ft => ft.count);
  
  // Age distribution
  const ageRanges = {
    '0-3 months': 0,
    '3-6 months': 0,
    '6-12 months': 0,
    '1-2 years': 0,
    '2+ years': 0
  };
  
  files.forEach(file => {
    const ageInMonths = file.ageInDays / 30;
    if (ageInMonths <= 3) ageRanges['0-3 months']++;
    else if (ageInMonths <= 6) ageRanges['3-6 months']++;
    else if (ageInMonths <= 12) ageRanges['6-12 months']++;
    else if (ageInMonths <= 24) ageRanges['1-2 years']++;
    else ageRanges['2+ years']++;
  });

  const html = `<!DOCTYPE html>
<html lang="en" class="dark">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Disk Storage Report - ${new Date().toLocaleDateString()}</title>
    <script src="https://cdn.tailwindcss.com"></script>
    <link rel="icon" type="image/x-icon" href="https://mohan-chinnappan-n5.github.io/dfv/img/mc_favIcon.ico" />
    <script src="https://cdn.jsdelivr.net/npm/chart.js"></script>
    <style>
        @import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap');
        body { font-family: 'Inter', sans-serif; }
        .stat-card { transition: transform 0.2s; }
        .stat-card:hover { transform: translateY(-4px); }
    </style>
</head>
<body class="bg-gray-900 text-gray-100">
    <div class="min-h-screen p-8">
        <!-- Header -->
        <header class="mb-12">
            <div class="flex items-center justify-between">
                <div>
                    <h1 class="text-4xl font-bold text-white mb-2">💾 Disk Storage Report</h1>
                    <p class="text-gray-400">Generated on ${new Date().toLocaleString()}</p>
                    <p class="text-gray-400">Scan path: <code class="text-blue-400">${scanPath}</code></p>
                </div>
                <div class="text-right">
                    <button onclick="downloadCSV()" class="bg-green-600 hover:bg-green-700 px-6 py-3 rounded-lg font-semibold transition">
                        📊 Download CSV Report
                    </button>
                </div>
            </div>
        </header>

        <!-- KPI Cards -->
        <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6 mb-12">
            <div class="stat-card bg-gradient-to-br from-blue-500 to-blue-700 rounded-xl p-6 shadow-lg">
                <div class="flex items-center justify-between mb-2">
                    <span class="text-blue-100 text-sm font-semibold">DISK SIZE</span>
                    <span class="text-3xl">💿</span>
                </div>
                <div class="text-3xl font-bold text-white mb-1">${diskUsage.size}</div>
                <div class="text-blue-100 text-sm">Total capacity</div>
            </div>

            <div class="stat-card bg-gradient-to-br from-red-500 to-red-700 rounded-xl p-6 shadow-lg">
                <div class="flex items-center justify-between mb-2">
                    <span class="text-red-100 text-sm font-semibold">USED SPACE</span>
                    <span class="text-3xl">📊</span>
                </div>
                <div class="text-3xl font-bold text-white mb-1">${diskUsage.used}</div>
                <div class="text-red-100 text-sm">${diskUsage.usedPercent}% utilized</div>
            </div>

            <div class="stat-card bg-gradient-to-br from-green-500 to-green-700 rounded-xl p-6 shadow-lg">
                <div class="flex items-center justify-between mb-2">
                    <span class="text-green-100 text-sm font-semibold">AVAILABLE</span>
                    <span class="text-3xl">✅</span>
                </div>
                <div class="text-3xl font-bold text-white mb-1">${diskUsage.available}</div>
                <div class="text-green-100 text-sm">Free space</div>
            </div>

            <div class="stat-card bg-gradient-to-br from-purple-500 to-purple-700 rounded-xl p-6 shadow-lg">
                <div class="flex items-center justify-between mb-2">
                    <span class="text-purple-100 text-sm font-semibold">CLEANABLE</span>
                    <span class="text-3xl">🗑️</span>
                </div>
                <div class="text-3xl font-bold text-white mb-1">${formatBytes(totalSize)}</div>
                <div class="text-purple-100 text-sm">${files.length} files found</div>
            </div>
        </div>

        <!-- Disk Usage Bar -->
        <div class="bg-gray-800 rounded-xl p-6 mb-8 border border-gray-700">
            <h2 class="text-xl font-bold text-white mb-4">📊 Disk Usage Breakdown</h2>
            <canvas id="diskBarChart" height="60"></canvas>
            <div class="flex gap-6 mt-4 text-sm text-gray-400">
                <span class="flex items-center gap-2"><span class="inline-block w-3 h-3 rounded-sm bg-red-500"></span>Used (${diskUsage.used} — ${diskUsage.usedPercent}%)</span>
                <span class="flex items-center gap-2"><span class="inline-block w-3 h-3 rounded-sm bg-purple-500"></span>Cleanable (${formatBytes(totalSize)})</span>
                <span class="flex items-center gap-2"><span class="inline-block w-3 h-3 rounded-sm bg-green-500"></span>Available (${diskUsage.available})</span>
            </div>
        </div>

        <!-- Filter Controls -->
        <div class="bg-gray-800 rounded-xl p-6 mb-8 border border-gray-700">
            <h2 class="text-xl font-bold text-white mb-4">🔍 Filter Options</h2>
            <div class="flex gap-4 items-center">
                <label class="text-gray-300">Show files older than:</label>
                <select id="ageFilter" onchange="filterFiles()" class="bg-gray-700 text-white px-4 py-2 rounded-lg border border-gray-600">
                    <option value="0" ${olderThanMonths === 0 ? 'selected' : ''}>All files</option>
                    <option value="3" ${olderThanMonths === 3 ? 'selected' : ''}>3 months</option>
                    <option value="6" ${olderThanMonths === 6 ? 'selected' : ''}>6 months</option>
                    <option value="12" ${olderThanMonths === 12 ? 'selected' : ''}>12 months</option>
                    <option value="24" ${olderThanMonths === 24 ? 'selected' : ''}>24 months</option>
                </select>
                <span id="visibleCount" class="text-gray-400 text-sm">${files.length} files shown</span>
            </div>
        </div>

        <!-- Charts -->
        <div class="grid grid-cols-1 lg:grid-cols-2 gap-8 mb-8">
            <div class="bg-gray-800 rounded-xl p-6 border border-gray-700">
                <h2 class="text-xl font-bold text-white mb-4">📁 Storage by File Type</h2>
                <canvas id="fileTypeChart"></canvas>
            </div>

            <div class="bg-gray-800 rounded-xl p-6 border border-gray-700">
                <h2 class="text-xl font-bold text-white mb-4">📅 File Age Distribution</h2>
                <canvas id="ageChart"></canvas>
            </div>
        </div>

        <!-- File Type Statistics -->
        <div class="bg-gray-800 rounded-xl p-6 mb-8 border border-gray-700">
            <h2 class="text-xl font-bold text-white mb-4">📋 File Type Statistics</h2>
            <div class="overflow-x-auto">
                <table class="w-full">
                    <thead>
                        <tr class="border-b border-gray-700">
                            <th class="text-left py-3 px-4 text-gray-400 font-semibold">Extension</th>
                            <th class="text-right py-3 px-4 text-gray-400 font-semibold">Count</th>
                            <th class="text-right py-3 px-4 text-gray-400 font-semibold">Total Size</th>
                            <th class="text-right py-3 px-4 text-gray-400 font-semibold">Percentage</th>
                        </tr>
                    </thead>
                    <tbody>
                        ${fileTypes.map(ft => {
                          const percentage = ((ft.totalSize / totalSize) * 100).toFixed(2);
                          return `
                            <tr class="border-b border-gray-700 hover:bg-gray-750">
                                <td class="py-3 px-4 text-blue-400 font-mono">${ft.type}</td>
                                <td class="py-3 px-4 text-right text-gray-300">${ft.count.toLocaleString()}</td>
                                <td class="py-3 px-4 text-right text-gray-300">${formatBytes(ft.totalSize)}</td>
                                <td class="py-3 px-4 text-right">
                                    <div class="flex items-center justify-end gap-2">
                                        <div class="w-24 h-2 bg-gray-700 rounded-full overflow-hidden">
                                            <div class="h-full bg-blue-500" style="width: ${percentage}%"></div>
                                        </div>
                                        <span class="text-gray-300">${percentage}%</span>
                                    </div>
                                </td>
                            </tr>
                          `;
                        }).join('')}
                    </tbody>
                </table>
            </div>
        </div>

        <!-- Large Files List -->
        <div class="bg-gray-800 rounded-xl p-6 mb-8 border border-gray-700">
            <h2 class="text-xl font-bold text-white mb-4">📦 Large Files (Top ${files.length})</h2>
            <div class="overflow-x-auto">
                <table class="w-full">
                    <thead>
                        <tr class="border-b border-gray-700">
                            <th class="text-left py-3 px-4 text-gray-400 font-semibold">#</th>
                            <th class="text-left py-3 px-4 text-gray-400 font-semibold">File Path</th>
                            <th class="text-right py-3 px-4 text-gray-400 font-semibold">Disk Size</th>
                            <th class="text-right py-3 px-4 text-gray-400 font-semibold">Logical Size</th>
                            <th class="text-right py-3 px-4 text-gray-400 font-semibold">Modified</th>
                            <th class="text-right py-3 px-4 text-gray-400 font-semibold">Age (days)</th>
                        </tr>
                    </thead>
                    <tbody>
                        ${files.map((file, index) => `
                            <tr class="file-row border-b border-gray-700 hover:bg-gray-750" data-age-days="${file.ageInDays}">
                                <td class="py-3 px-4 text-gray-400">${index + 1}</td>
                                <td class="py-3 px-4 text-gray-300 font-mono text-sm">${file.path}</td>
                                <td class="py-3 px-4 text-right text-blue-400 font-semibold">${formatBytes(file.size)}</td>
                                <td class="py-3 px-4 text-right text-gray-500 text-sm">${file.logicalSize !== file.size ? formatBytes(file.logicalSize) : '—'}</td>
                                <td class="py-3 px-4 text-right text-gray-400">${file.modified.toLocaleDateString()}</td>
                                <td class="py-3 px-4 text-right">
                                    <span class="px-2 py-1 rounded ${file.ageInDays > 365 ? 'bg-red-900 text-red-200' : file.ageInDays > 180 ? 'bg-yellow-900 text-yellow-200' : 'bg-green-900 text-green-200'}">${file.ageInDays}</span>
                                </td>
                            </tr>
                        `).join('')}
                    </tbody>
                </table>
            </div>
        </div>

        <!-- Cleanup Script -->
        <div class="bg-gray-800 rounded-xl p-6 border border-gray-700">
            <h2 class="text-xl font-bold text-white mb-4">🗑️ Cleanup Script</h2>
            <p class="text-gray-400 mb-4">
                This script will delete ${files.length} files and free up approximately ${formatBytes(totalSize)}.
                <strong class="text-yellow-400">⚠️ Use with caution!</strong> The script includes a confirmation prompt.
            </p>
            <div class="relative">
                <button onclick="copyScript()" class="absolute top-4 right-4 bg-blue-600 hover:bg-blue-700 px-4 py-2 rounded-lg text-sm font-semibold transition z-10">
                    📋 Copy Script
                </button>
                <pre class="bg-gray-900 text-gray-300 p-6 rounded-lg overflow-x-auto border border-gray-700"><code id="cleanupScript">${deleteScript.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</code></pre>
            </div>
            <div class="mt-4 bg-yellow-900/20 border border-yellow-700 rounded-lg p-4">
                <p class="text-yellow-300 text-sm">
                    <strong>💡 Usage:</strong><br>
                    1. Copy the script above<br>
                    2. Save it to a file (e.g., <code>cleanup.sh</code>)<br>
                    3. Make it executable: <code>chmod +x cleanup.sh</code><br>
                    4. Run it: <code>./cleanup.sh</code>
                </p>
            </div>
        </div>

        <!-- Footer -->
        <footer class="mt-12 pt-8 border-t border-gray-800 text-center text-gray-400">
            <p>Generated by Disk Storage Manager | ${new Date().toLocaleString()}</p>
        </footer>
    </div>

    <script>
        // Chart.js default config
        Chart.defaults.color = '#9CA3AF';
        Chart.defaults.borderColor = '#374151';

        // Disk Usage Horizontal Bar
        const diskBarCtx = document.getElementById('diskBarChart').getContext('2d');
        const totalBytes = ${diskUsage.totalBytes};
        const cleanableBytes = ${totalSize};
        const usedOtherBytes = ${diskUsage.usedBytes} - cleanableBytes;
        const availBytes = ${diskUsage.availBytes};
        new Chart(diskBarCtx, {
            type: 'bar',
            data: {
                labels: ['Disk'],
                datasets: [
                    {
                        label: 'Used',
                        data: [usedOtherBytes],
                        backgroundColor: '#EF4444',
                        borderWidth: 0,
                        borderRadius: 0
                    },
                    {
                        label: 'Cleanable',
                        data: [cleanableBytes],
                        backgroundColor: '#8B5CF6',
                        borderWidth: 0,
                        borderRadius: 0
                    },
                    {
                        label: 'Available',
                        data: [availBytes],
                        backgroundColor: '#10B981',
                        borderWidth: 0,
                        borderRadius: 0
                    }
                ]
            },
            options: {
                indexAxis: 'y',
                responsive: true,
                maintainAspectRatio: true,
                plugins: {
                    legend: { display: false },
                    tooltip: {
                        callbacks: {
                            label: function(ctx) {
                                const gb = (ctx.parsed.x / 1073741824).toFixed(2);
                                const pct = ((ctx.parsed.x / totalBytes) * 100).toFixed(1);
                                return ctx.dataset.label + ': ' + gb + ' GB (' + pct + '%)';
                            }
                        }
                    }
                },
                scales: {
                    x: {
                        stacked: true,
                        display: false,
                        max: totalBytes
                    },
                    y: {
                        stacked: true,
                        display: false
                    }
                }
            }
        });

        // File Type Chart
        const fileTypeCtx = document.getElementById('fileTypeChart').getContext('2d');
        new Chart(fileTypeCtx, {
            type: 'doughnut',
            data: {
                labels: ${JSON.stringify(fileTypeLabels)},
                datasets: [{
                    data: ${JSON.stringify(fileTypeData)},
                    backgroundColor: [
                        '#3B82F6', '#EF4444', '#10B981', '#F59E0B', '#8B5CF6',
                        '#EC4899', '#06B6D4', '#84CC16', '#F97316', '#6366F1'
                    ],
                    borderWidth: 2,
                    borderColor: '#1F2937'
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: true,
                plugins: {
                    legend: {
                        position: 'right',
                        labels: { color: '#9CA3AF', padding: 15 }
                    },
                    tooltip: {
                        callbacks: {
                            label: function(context) {
                                return context.label + ': ' + context.parsed + ' GB';
                            }
                        }
                    }
                }
            }
        });

        // Age Distribution Chart
        const ageCtx = document.getElementById('ageChart').getContext('2d');
        new Chart(ageCtx, {
            type: 'bar',
            data: {
                labels: ${JSON.stringify(Object.keys(ageRanges))},
                datasets: [{
                    label: 'Number of Files',
                    data: ${JSON.stringify(Object.values(ageRanges))},
                    backgroundColor: '#3B82F6',
                    borderColor: '#2563EB',
                    borderWidth: 1
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: true,
                plugins: {
                    legend: { display: false }
                },
                scales: {
                    y: {
                        beginAtZero: true,
                        ticks: { color: '#9CA3AF' },
                        grid: { color: '#374151' }
                    },
                    x: {
                        ticks: { color: '#9CA3AF' },
                        grid: { color: '#374151' }
                    }
                }
            }
        });

        // Copy script function
        function copyScript() {
            const script = document.getElementById('cleanupScript').textContent;
            navigator.clipboard.writeText(script).then(() => {
                alert('✅ Script copied to clipboard!');
            });
        }

        // Download CSV function
        function downloadCSV() {
            const csvContent = ${JSON.stringify(generateCSVReport(files, diskUsage, fileTypes))};
            const blob = new Blob([csvContent], { type: 'text/csv' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = 'disk-storage-report-' + new Date().toISOString().split('T')[0] + '.csv';
            a.click();
            URL.revokeObjectURL(url);
        }

        // Filter files function
        function filterFiles() {
            const months = parseInt(document.getElementById('ageFilter').value);
            const minDays = months * 30;
            let visible = 0;
            document.querySelectorAll('.file-row').forEach(row => {
                const age = parseInt(row.dataset.ageDays);
                const show = age >= minDays;
                row.style.display = show ? '' : 'none';
                if (show) visible++;
            });
            document.getElementById('visibleCount').textContent = visible + ' files shown';
        }
    </script>
</body>
</html>`;

  return html;
}

// CLI Setup
program
  .name('diskclean')
  .description('macOS Disk Storage Management Tool')
  .version('1.0.0');

program
  .command('scan')
  .description('Scan directory for large files and generate report')
  .option('-d, --directory <path>', 'Directory to scan', os.homedir())
  .option('-s, --min-size <mb>', 'Minimum file size in MB', '100')
  .option('-o, --older-than <months>', 'Only show files older than X months', '0')
  .option('-l, --limit <number>', 'Maximum number of files to show', '100')
  .option('--depth <number>', 'Maximum directory depth to recurse', '10')
  .option('--include-hidden', 'Include hidden directories (e.g. ~/Library/Caches)', false)
  .option('--no-open', 'Do not auto-open HTML report in browser')
  .option('--html <file>', 'Output HTML report file', 'disk-report.html')
  .option('--csv <file>', 'Output CSV report file', 'disk-report.csv')
  .action((options) => {
    const directory = options.directory;
    const minSize = parseInt(options.minSize);
    const olderThanMonths = parseInt(options.olderThan);
    const limit = parseInt(options.limit);
    const maxDepth = parseInt(options.depth);
    const includeHidden = options.includeHidden;

    console.log('\n🔍 Starting disk storage analysis...\n');
    
    // Get disk usage
    const diskUsage = getDiskUsage();
    if (!diskUsage) {
      console.error('❌ Failed to get disk usage information');
      process.exit(1);
    }

    console.log('💾 Disk Usage:');
    console.log(`   Total: ${diskUsage.size}`);
    console.log(`   Used: ${diskUsage.used} (${diskUsage.usedPercent}%)`);
    console.log(`   Available: ${diskUsage.available}\n`);

    // Find large files
    const files = findLargeFiles(directory, minSize, olderThanMonths, limit, maxDepth, includeHidden);
    
    if (files.length === 0) {
      console.log('✨ No large files found matching the criteria.');
      return;
    }

    console.log(`\n📊 Found ${files.length} large files`);
    
    // Analyze file types
    const fileTypes = analyzeFileTypes(files);
    
    const totalSize = files.reduce((sum, f) => sum + f.size, 0);
    console.log(`💾 Total size: ${formatBytes(totalSize)}\n`);

    // Generate reports
    console.log('📝 Generating reports...');
    
    // HTML Report
    const html = generateHTMLReport(files, diskUsage, fileTypes, olderThanMonths, directory);
    fs.writeFileSync(options.html, html);
    console.log(`✅ HTML report saved: ${options.html}`);
    
    // CSV Report
    const csv = generateCSVReport(files, diskUsage, fileTypes);
    fs.writeFileSync(options.csv, csv);
    console.log(`✅ CSV report saved: ${options.csv}`);
    
    // Open HTML report
    if (options.open !== false) {
      console.log('\n🌐 Opening report in browser...');
      try {
        execFileSync('open', [options.html]);
      } catch (error) {
        console.log(`📄 Please open ${options.html} in your browser`);
      }
    } else {
      console.log(`\n📄 Report saved: ${options.html}`);
    }
    
    console.log('\n✨ Done!\n');
  });

program.parse(process.argv);