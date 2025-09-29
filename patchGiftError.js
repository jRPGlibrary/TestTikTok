// Patch pour résoudre le problème de giftDetails.giftImage
const fs = require('fs');
const path = require('path');

// Chemin vers le fichier à patcher
const filePath = path.join(__dirname, 'node_modules', 'tiktok-live-connector', 'dist', 'lib', '_legacy', 'data-converter.js');

// Vérifier si le fichier existe
if (!fs.existsSync(filePath)) {
    console.error('❌ Fichier à patcher introuvable:', filePath);
    process.exit(1);
}

// Lire le contenu du fichier
let content = fs.readFileSync(filePath, 'utf8');

// Rechercher la ligne problématique
const problematicCode = 'if (webcastObject.giftDetails.giftImage) {';
const fixedCode = 'if (webcastObject.giftDetails && webcastObject.giftDetails.giftImage) {';

// Remplacer la ligne problématique
if (content.includes(problematicCode)) {
    content = content.replace(problematicCode, fixedCode);
    
    // Écrire le contenu modifié dans le fichier
    fs.writeFileSync(filePath, content, 'utf8');
    console.log('✅ Patch appliqué avec succès!');
} else {
    console.log('⚠️ La ligne problématique n\'a pas été trouvée. Le fichier a peut-être déjà été patché ou modifié.');
}