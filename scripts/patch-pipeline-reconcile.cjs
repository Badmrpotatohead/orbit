const fs = require('fs');
const path = 'C:/Sivants Projects/orbit/src/modules/pipeline.js';
let src = fs.readFileSync(path, 'utf8');

const oldSuccess = `if(r.ok){showToast('Reconciled — review the revised prompt','success');rpPipelineRefresh()}`;
const newSuccess = `if(r.ok){rpPipelineRefresh().then(function(){var itemId=\${item.id};var card=document.querySelector('[data-queue-row-id="'+\${item.queueRowId}+'"]');var expandEl=document.getElementById('rp-pl-expand-'+itemId);if(expandEl)expandEl.classList.add('open');var promptSection=document.getElementById('rp-pl-prompt-section-'+itemId);if(promptSection)promptSection.style.display='';if(card)card.scrollIntoView({behavior:'smooth',block:'nearest'});showToast('✅ Reconciled — review the revised prompt below','success')})}`;

const count = (src.match(new RegExp(oldSuccess.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length;
console.log('Occurrences found:', count);

if (count !== 2) { console.log('Expected 2, aborting'); process.exit(1); }

const result = src.split(oldSuccess).join(newSuccess);
fs.writeFileSync(path, result, 'utf8');
console.log('Done - pipeline.js patched');
