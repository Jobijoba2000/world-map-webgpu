const sharp = require('sharp');
const path = require('path');
const fs = require('fs');

const variants = [
    { name: 'original', label: 'Original (Redimensionné)', process: (s) => s },
    { name: 'bright', label: 'Bright', process: (s) => s.modulate({ brightness: 1.6, saturation: 1.1 }) },
    { name: 'vibrant', label: 'Vibrant', process: (s) => s.modulate({ brightness: 1.2, saturation: 1.6 }).sharpen() },
    { name: 'pro', label: 'Pro Mix', process: (s) => s.modulate({ brightness: 1.8, saturation: 1.35 }).sharpen().gamma(1.1) },
    { name: 'extreme', label: 'EXTRÊME', process: (s) => s.modulate({ brightness: 2.2, saturation: 2.0 }).clahe({ width: 500, height: 500 }).sharpen({ sigma: 1.2 }) },
    { name: 'balanced', label: 'Balanced', process: (s) => s.modulate({ brightness: 1.3, saturation: 1.25 }).gamma(1.05) }
];

async function processAllMonths() {
    const satelliteDir = path.join(__dirname, '../public/textures/satellite');
    if (!fs.existsSync(satelliteDir)) {
        console.error("Dossier satellite introuvable.");
        return;
    }

    const months = fs.readdirSync(satelliteDir).filter(f => fs.statSync(path.join(satelliteDir, f)).isDirectory());

    for (const month of months) {
        const monthPath = path.join(satelliteDir, month);
        const files = fs.readdirSync(monthPath);

        // Chercher l'image source (le fichier le plus lourd ou contenant 'world.topo')
        const sourceFile = files.find(f => f.includes('world.topo') && f.endsWith('.jpg')) || files.find(f => f.endsWith('.jpg') && !variants.some(v => f.includes(v.name)));

        if (!sourceFile) {
            console.log(`[${month}] Aucun fichier source trouvé. Passe.`);
            continue;
        }

        console.log(`\n--- Traitement du mois : ${month} (Source : ${sourceFile}) ---`);

        const inputPath = path.join(monthPath, sourceFile);

        for (const variant of variants) {
            const outName = `${variant.name}.jpg`;
            const outPath = path.join(monthPath, outName);

            // Ne pas écraser l'original si par chance il s'appelait déjà original.jpg
            if (outName === sourceFile) continue;

            console.log(`  > ${variant.label}...`);
            let pipeline = sharp(inputPath).resize(16384, 8192, { fit: 'fill' });
            pipeline = variant.process(pipeline);

            await pipeline
                .jpeg({ quality: 90, chromaSubsampling: '4:4:4' })
                .toFile(outPath);
        }
    }
    console.log("\n--- Toutes les saisons ont été traitées ! ---");
}

processAllMonths();
