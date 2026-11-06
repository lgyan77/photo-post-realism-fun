const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const sharp = require('sharp');
const exifParser = require('exif-parser');

// Configuration
const CONFIG = {
  contentFile: './content.json',
  outputFile: './data/photos.json',
  cacheFile: './.build-cache.json', // Local incremental-build cache (gitignored, like originals)
  originalsDir: './images/originals',
  webDir: './images/web',           // Web versions for lightbox (desktop)
  mobileDir: './images/mobile',     // Mobile versions for lightbox (phones/tablets)
  thumbsDir: './images/thumbs',
  thumbWidth: 400,                  // Width for thumbnails (grid)
  thumbQuality: 85,
  mobileMaxDimension: 1280,         // Max dimension for mobile lightbox
  mobileQuality: 85,
  webMaxDimension: 2560,            // Max dimension for web versions (lightbox)
  webQuality: 90,                   // Higher quality for viewing
  imageExtensions: ['.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif'],

  // About page: before/after example (thumbnails only)
  aboutOriginalsDir: './images/about/originals',
  aboutThumbsDir: './images/about/thumbs',
  aboutDataFile: './data/about.json',
  aboutThumbMaxDimension: 1000
};

// Ensure directories exist
function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

// Rename files with leading underscores (GitHub Pages compatibility)
function renameUnderscoreFiles(dirPath) {
  if (!fs.existsSync(dirPath)) return 0;
  
  let renamedCount = 0;
  const items = fs.readdirSync(dirPath);
  
  items.forEach(item => {
    const fullPath = path.join(dirPath, item);
    const stat = fs.statSync(fullPath);
    
    if (stat.isDirectory()) {
      // Recursively process subdirectories
      renamedCount += renameUnderscoreFiles(fullPath);
    } else if (stat.isFile() && item.startsWith('_')) {
      // Remove leading underscore(s)
      const newName = item.replace(/^_+/, '');
      const newPath = path.join(dirPath, newName);
      
      if (fs.existsSync(newPath)) {
        console.warn(`  ⚠️  Skipped: ${item} (target already exists: ${newName})`);
      } else {
        fs.renameSync(fullPath, newPath);
        console.log(`  ✓ Renamed: ${item} → ${newName}`);
        renamedCount++;
      }
    }
  });
  
  return renamedCount;
}

// Extract EXIF data from image buffer
function extractExif(buffer) {
  try {
    const parser = exifParser.create(buffer);
    const result = parser.parse();
    return result.tags;
  } catch (error) {
    console.warn('Could not parse EXIF data:', error.message);
    return null;
  }
}

// Format camera name
function formatCamera(exif) {
  if (!exif) return null;
  
  const make = exif.Make?.trim();
  const model = exif.Model?.trim();
  
  if (make && model) {
    // Remove redundant make name from model if present
    const modelClean = model.startsWith(make) ? model : `${make} ${model}`;
    return modelClean;
  } else if (model) {
    return model;
  } else if (make) {
    return make;
  }
  
  return null;
}

// Format lens name
function formatLens(exif) {
  if (!exif) return null;
  
  return exif.LensModel?.trim() || exif.LensInfo?.trim() || null;
}

// Format focal length
function formatFocalLength(exif) {
  if (!exif || !exif.FocalLength) return null;
  return `${Math.round(exif.FocalLength)}mm`;
}

// Format aperture
function formatAperture(exif) {
  if (!exif || !exif.FNumber) return null;
  return `f/${exif.FNumber.toFixed(1)}`;
}

// Format ISO
function formatISO(exif) {
  if (!exif || !exif.ISO) return null;
  return `ISO ${exif.ISO}`;
}

// Format shutter speed
function formatShutterSpeed(exif) {
  if (!exif || !exif.ExposureTime) return null;
  const speed = exif.ExposureTime;
  if (speed >= 1) {
    return `${speed}s`;
  } else {
    return `1/${Math.round(1 / speed)}s`;
  }
}

// Get date from EXIF or file stats
function getPhotoDate(exif, fileStats) {
  if (exif && exif.DateTimeOriginal) {
    return new Date(exif.DateTimeOriginal * 1000).toISOString();
  } else if (exif && exif.CreateDate) {
    return new Date(exif.CreateDate * 1000).toISOString();
  } else {
    return fileStats.birthtime.toISOString();
  }
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

// Fingerprint of every setting that affects generated files; a change invalidates the cache.
function getOutputSettingsHash() {
  const { thumbWidth, thumbQuality, mobileMaxDimension, mobileQuality, webMaxDimension, webQuality } = CONFIG;
  return sha256(JSON.stringify({
    thumbWidth, thumbQuality, mobileMaxDimension, mobileQuality, webMaxDimension, webQuality,
    sharp: sharp.versions && sharp.versions.vips
  }));
}

function getOutputPaths(folder, filename) {
  return {
    thumb: path.join(CONFIG.thumbsDir, folder, filename),
    mobile: path.join(CONFIG.mobileDir, folder, filename),
    web: path.join(CONFIG.webDir, folder, filename)
  };
}

function loadBuildCache(settingsHash, fullRebuild) {
  const empty = { settingsHash, photos: {} };
  if (fullRebuild) {
    console.log('🔁 Full rebuild requested (--full)\n');
    return empty;
  }
  try {
    const cache = JSON.parse(fs.readFileSync(CONFIG.cacheFile, 'utf8'));
    if (cache.settingsHash !== settingsHash || !cache.photos) {
      console.log('🔁 Image settings changed since last build - rebuilding all photos\n');
      return empty;
    }
    return cache;
  } catch {
    console.log('ℹ️  No build cache found - processing all photos\n');
    return empty;
  }
}

function saveBuildCache(cache) {
  const tmpPath = `${CONFIG.cacheFile}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(cache, null, 2));
  fs.renameSync(tmpPath, CONFIG.cacheFile);
}

// Returns the cache entry (possibly with refreshed size/mtime) if the original is unchanged
// and all generated files still exist; otherwise null.
function getUnchangedCacheEntry(cached, imagePath, fileStats, outputPaths) {
  if (!cached || !cached.photo) return null;
  if (!Object.values(outputPaths).every(p => fs.existsSync(p))) return null;
  if (cached.size === fileStats.size && cached.mtimeMs === fileStats.mtimeMs) return cached;
  // Timestamp changed (e.g. copied or touched): compare content before reprocessing
  if (cached.size !== fileStats.size) return null;
  if (sha256(fs.readFileSync(imagePath)) !== cached.hash) return null;
  return { ...cached, mtimeMs: fileStats.mtimeMs };
}

// Process a single image; returns photo data (without id) and the original's content hash
async function processImage(imagePath, section) {
  const filename = path.basename(imagePath);
  const fileStats = fs.statSync(imagePath);
  
  console.log(`Processing: ${section.folder}/${filename}`);
  
  // Read image buffer
  const buffer = fs.readFileSync(imagePath);
  
  // Extract EXIF
  const exif = extractExif(buffer);
  
  const outputPaths = getOutputPaths(section.folder, filename);
  Object.values(outputPaths).forEach(p => ensureDir(path.dirname(p)));
  
  // Generate thumbnail
  await sharp(buffer)
    .resize(CONFIG.thumbWidth, null, {
      fit: 'inside',
      withoutEnlargement: true
    })
    .jpeg({ quality: CONFIG.thumbQuality })
    .toFile(outputPaths.thumb);
  
  console.log(`  ✓ Thumbnail created`);
  
  // Generate mobile version (for lightbox on phones/tablets)
  await sharp(buffer)
    .resize(CONFIG.mobileMaxDimension, CONFIG.mobileMaxDimension, {
      fit: 'inside',
      withoutEnlargement: true
    })
    .jpeg({ quality: CONFIG.mobileQuality, mozjpeg: true })
    .toFile(outputPaths.mobile);
  
  console.log(`  ✓ Mobile version created`);
  
  // Generate web version (for lightbox display on desktop)
  await sharp(buffer)
    .resize(CONFIG.webMaxDimension, CONFIG.webMaxDimension, {
      fit: 'inside',
      withoutEnlargement: true
    })
    .jpeg({ quality: CONFIG.webQuality, mozjpeg: true })
    .toFile(outputPaths.web);
  
  console.log(`  ✓ Web version created`);
  
  // Get web version dimensions (these are what users will see on desktop)
  const webMetadata = await sharp(outputPaths.web).metadata();
  
  // Build photo data object - only include fields that exist
  const photoData = {
    url: `images/web/${section.folder}/${filename}`,
    mobileUrl: `images/mobile/${section.folder}/${filename}`,
    thumb: `images/thumbs/${section.folder}/${filename}`,
    width: webMetadata.width,
    height: webMetadata.height,
    date: getPhotoDate(exif, fileStats)
  };
  
  // Add EXIF metadata only if available
  const camera = formatCamera(exif);
  if (camera) photoData.camera = camera;
  
  const lens = formatLens(exif);
  if (lens) photoData.lens = lens;
  
  const focalLength = formatFocalLength(exif);
  if (focalLength) photoData.focalLength = focalLength;
  
  const aperture = formatAperture(exif);
  if (aperture) photoData.aperture = aperture;
  
  const iso = formatISO(exif);
  if (iso) photoData.iso = iso;
  
  const shutterSpeed = formatShutterSpeed(exif);
  if (shutterSpeed) photoData.shutterSpeed = shutterSpeed;
  
  console.log(`  ✓ Metadata extracted`);
  
  return { photo: photoData, hash: sha256(buffer) };
}

function listImageFiles(dirPath) {
  if (!fs.existsSync(dirPath)) return [];
  return fs.readdirSync(dirPath)
    .filter(file => {
      const ext = path.extname(file).toLowerCase();
      return CONFIG.imageExtensions.includes(ext);
    })
    .sort();
}

function pickBeforeAfter(files) {
  if (!files || files.length === 0) return { before: null, after: null };

  const lower = files.map(f => ({ file: f, lower: f.toLowerCase() }));
  const before = lower.find(x => x.lower.includes('before'))?.file || null;
  const after = lower.find(x => x.lower.includes('after'))?.file || null;

  if (before && after) return { before, after };

  // If exactly two, use alphabetical order unless we found one of the keywords
  if (files.length === 2) {
    if (before && !after) return { before, after: files.find(f => f !== before) || null };
    if (after && !before) return { before: files.find(f => f !== after) || null, after };
    return { before: files[0], after: files[1] };
  }

  // Fallback: take first two alphabetically (and if one keyword exists, prefer it)
  const fallback = files.slice(0, 2);
  if (before && !fallback.includes(before)) fallback[0] = before;
  if (after && !fallback.includes(after)) fallback[1] = after;
  return { before: fallback[0] || null, after: fallback[1] || null };
}

async function buildAboutComparison() {
  const dir = CONFIG.aboutOriginalsDir;
  if (!fs.existsSync(dir)) {
    console.log('\nℹ️  About images folder not found, skipping about thumbnails');
    return;
  }

  // Rename leading underscore files for GH Pages compatibility
  const renamedCount = renameUnderscoreFiles(dir);
  if (renamedCount > 0) {
    console.log(`\n🔄 About images: renamed ${renamedCount} file(s) to remove leading underscores`);
  }

  const files = listImageFiles(dir);
  if (files.length === 0) {
    console.log('\nℹ️  No about images found, skipping about thumbnails');
    return;
  }

  ensureDir(CONFIG.aboutThumbsDir);
  ensureDir(path.dirname(CONFIG.aboutDataFile));

  console.log(`\n🧩 Building About thumbnails (${files.length} image(s))...`);

  // Create thumbs for all images in the directory (future-proof)
  for (const filename of files) {
    const srcPath = path.join(dir, filename);
    const dstPath = path.join(CONFIG.aboutThumbsDir, filename);
    const buffer = fs.readFileSync(srcPath);

    await sharp(buffer)
      .resize(CONFIG.aboutThumbMaxDimension, CONFIG.aboutThumbMaxDimension, {
        fit: 'inside',
        withoutEnlargement: true
      })
      .jpeg({ quality: 85, mozjpeg: true })
      .toFile(dstPath);
  }

  const pair = pickBeforeAfter(files);
  const aboutJson = {
    comparison: {
      before: pair.before ? {
        full: `images/about/originals/${pair.before}`,
        thumb: `images/about/thumbs/${pair.before}`
      } : null,
      after: pair.after ? {
        full: `images/about/originals/${pair.after}`,
        thumb: `images/about/thumbs/${pair.after}`
      } : null
    },
    files: files.map(f => ({
      full: `images/about/originals/${f}`,
      thumb: `images/about/thumbs/${f}`
    }))
  };

  fs.writeFileSync(CONFIG.aboutDataFile, JSON.stringify(aboutJson, null, 2));
  console.log(`✓ Generated: ${CONFIG.aboutDataFile}`);
}

// Process all images in a section folder.
// `ctx` carries the previous cache, the cache being built, the set of expected output
// paths (relative "folder/file"), and counters.
async function processSection(section, ctx) {
  const sectionDir = path.join(CONFIG.originalsDir, section.folder);
  
  if (!fs.existsSync(sectionDir)) {
    console.warn(`⚠️  Warning: Folder not found: ${sectionDir}`);
    return {
      ...section,
      photos: []
    };
  }
  
  // Get all image files
  const files = fs.readdirSync(sectionDir)
    .filter(file => {
      const ext = path.extname(file).toLowerCase();
      return CONFIG.imageExtensions.includes(ext);
    })
    .sort(); // Alphabetical order
  
  if (files.length === 0) {
    console.warn(`⚠️  Warning: No images found in ${sectionDir}`);
    return {
      ...section,
      photos: []
    };
  }
  
  console.log(`\n📁 Processing section: ${section.title} (${files.length} images)`);
  
  // Process each image, reusing previous output when the original is unchanged
  const photos = [];
  for (let i = 0; i < files.length; i++) {
    const filename = files[i];
    const imagePath = path.join(sectionDir, filename);
    const relPath = `${section.folder}/${filename}`;
    // Keep outputs of failed images too, so a transient error never deletes published files
    ctx.expectedOutputs.add(relPath);
    try {
      const fileStats = fs.statSync(imagePath);
      let entry = getUnchangedCacheEntry(
        ctx.previousCache.photos[relPath], imagePath, fileStats, getOutputPaths(section.folder, filename)
      );
      if (entry) {
        ctx.skipped++;
      } else {
        const { photo, hash } = await processImage(imagePath, section);
        entry = { size: fileStats.size, mtimeMs: fileStats.mtimeMs, hash, photo };
        ctx.processed++;
      }
      ctx.nextCache.photos[relPath] = entry;
      photos.push({ id: `${section.id}-${i + 1}`, ...entry.photo });
    } catch (error) {
      console.error(`  ✗ Error processing ${filename}:`, error.message);
    }
  }
  
  return {
    id: section.id,
    title: section.title,
    description: section.description,
    photos
  };
}

function listFilesRecursive(dirPath) {
  if (!fs.existsSync(dirPath)) return [];
  return fs.readdirSync(dirPath, { withFileTypes: true }).flatMap(entry => {
    const fullPath = path.join(dirPath, entry.name);
    return entry.isDirectory() ? listFilesRecursive(fullPath) : [fullPath];
  });
}

function removeEmptyDirs(dirPath, isRoot = true) {
  if (!fs.existsSync(dirPath)) return;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.isDirectory()) removeEmptyDirs(path.join(dirPath, entry.name), false);
  }
  if (!isRoot && fs.readdirSync(dirPath).length === 0) fs.rmdirSync(dirPath);
}

// Delete generated images whose original was removed or renamed.
// Only touches the generated folders; never the originals.
// Outputs of sections whose originals folder is missing are kept (originals may be offline).
function removeStaleOutputs(expectedOutputs, protectedFolders) {
  let removed = 0;
  for (const outDir of [CONFIG.thumbsDir, CONFIG.mobileDir, CONFIG.webDir]) {
    for (const fullPath of listFilesRecursive(outDir)) {
      if (!CONFIG.imageExtensions.includes(path.extname(fullPath).toLowerCase())) continue;
      const relPath = path.relative(outDir, fullPath).split(path.sep).join('/');
      if (expectedOutputs.has(relPath)) continue;
      if (protectedFolders.some(folder => relPath.startsWith(`${folder}/`))) continue;
      fs.unlinkSync(fullPath);
      console.log(`  🗑  Removed: ${path.join(outDir, relPath)}`);
      removed++;
    }
    removeEmptyDirs(outDir);
  }
  return removed;
}

// Main build function
async function build() {
  const fullRebuild = process.argv.includes('--full');

  console.log('🚀 Starting photo build process...\n');
  
  // Ensure output directory exists
  ensureDir(path.dirname(CONFIG.outputFile));
  
  // Rename files with leading underscores (for GitHub Pages compatibility)
  console.log('🔄 Checking for files with leading underscores...');
  const renamedCount = renameUnderscoreFiles(CONFIG.originalsDir);
  if (renamedCount > 0) {
    console.log(`✓ Renamed ${renamedCount} file(s) to remove leading underscores\n`);
  } else {
    console.log('✓ No files needed renaming\n');
  }
  
  // Read content configuration
  let content;
  try {
    content = JSON.parse(fs.readFileSync(CONFIG.contentFile, 'utf8'));
  } catch (error) {
    console.error('❌ Error reading content.json:', error.message);
    process.exit(1);
  }
  
  const settingsHash = getOutputSettingsHash();
  const ctx = {
    previousCache: loadBuildCache(settingsHash, fullRebuild),
    nextCache: { settingsHash, photos: {} },
    expectedOutputs: new Set(),
    processed: 0,
    skipped: 0
  };

  // Process all sections
  const sections = [];
  for (const section of content.sections) {
    const processedSection = await processSection(section, ctx);
    sections.push(processedSection);
  }

  saveBuildCache(ctx.nextCache);

  let removedCount = 0;
  if (fs.existsSync(CONFIG.originalsDir)) {
    console.log('\n🧹 Removing generated images of deleted/renamed originals...');
    const protectedFolders = content.sections
      .map(s => s.folder)
      .filter(folder => !fs.existsSync(path.join(CONFIG.originalsDir, folder)));
    removedCount = removeStaleOutputs(ctx.expectedOutputs, protectedFolders);
    if (removedCount === 0) console.log('  ✓ Nothing to remove');
  } else {
    console.warn(`\n⚠️  ${CONFIG.originalsDir} not found - skipping cleanup of generated images`);
  }

  // Build About page thumbnails/data (before/after groundwork)
  await buildAboutComparison();
  
  // Write output JSON
  const output = { sections };
  fs.writeFileSync(CONFIG.outputFile, JSON.stringify(output, null, 2));
  
  console.log(`\n✅ Build complete!`);
  console.log(`📄 Generated: ${CONFIG.outputFile}`);
  
  // Summary
  const totalPhotos = sections.reduce((sum, s) => sum + s.photos.length, 0);
  console.log(`\n📊 Summary:`);
  console.log(`   Sections: ${sections.length}`);
  console.log(`   Photos: ${totalPhotos}`);
  console.log(`   Processed: ${ctx.processed}, unchanged (skipped): ${ctx.skipped}, removed outputs: ${removedCount}`);
  
  // Update social preview image in index.html
  updateSocialPreviewImage(sections);
}

// Update the Open Graph image meta tag in index.html
function updateSocialPreviewImage(sections) {
  const indexPath = './index.html';
  
  if (!fs.existsSync(indexPath)) {
    console.warn('\n⚠️  index.html not found, skipping meta tag update');
    return;
  }
  
  // Get first photo from first section
  const firstPhoto = sections[0]?.photos[0];
  if (!firstPhoto) {
    console.warn('\n⚠️  No photos found, skipping meta tag update');
    return;
  }
  
  // Read index.html
  let html = fs.readFileSync(indexPath, 'utf8');
  
  // Build the full URL using thumbnail for faster social preview loading
  // Replace 'web' with 'thumbs' in the URL
  const thumbUrl = firstPhoto.url.replace('/web/', '/thumbs/');
  const imageUrl = `https://lgyan77.github.io/photo-post-realism-fun/${thumbUrl}`;
  
  // Update og:image meta tag
  const ogImageRegex = /<meta\s+property="og:image"\s+content="[^"]*"\s*\/?>/;
  const newOgImageTag = `<meta property="og:image" content="${imageUrl}">`;
  if (ogImageRegex.test(html)) {
    html = html.replace(ogImageRegex, newOgImageTag);
  }
  
  // Update og:image:secure_url meta tag
  const ogImageSecureRegex = /<meta\s+property="og:image:secure_url"\s+content="[^"]*"\s*\/?>/;
  const newOgImageSecureTag = `<meta property="og:image:secure_url" content="${imageUrl}">`;
  if (ogImageSecureRegex.test(html)) {
    html = html.replace(ogImageSecureRegex, newOgImageSecureTag);
  }
  
  // Update og:image:width meta tag
  const ogImageWidthRegex = /<meta\s+property="og:image:width"\s+content="[^"]*"\s*\/?>/;
  const newOgImageWidthTag = `<meta property="og:image:width" content="${firstPhoto.width}">`;
  if (ogImageWidthRegex.test(html)) {
    html = html.replace(ogImageWidthRegex, newOgImageWidthTag);
  }
  
  // Update og:image:height meta tag
  const ogImageHeightRegex = /<meta\s+property="og:image:height"\s+content="[^"]*"\s*\/?>/;
  const newOgImageHeightTag = `<meta property="og:image:height" content="${firstPhoto.height}">`;
  if (ogImageHeightRegex.test(html)) {
    html = html.replace(ogImageHeightRegex, newOgImageHeightTag);
  }
  
  // Update twitter:image meta tag
  const twitterImageRegex = /<meta\s+name="twitter:image"\s+content="[^"]*"\s*\/?>/;
  const newTwitterImageTag = `<meta name="twitter:image" content="${imageUrl}">`;
  if (twitterImageRegex.test(html)) {
    html = html.replace(twitterImageRegex, newTwitterImageTag);
  }
  
  console.log(`\n🖼️  Updated social preview meta tags to: ${firstPhoto.url} (${firstPhoto.width}x${firstPhoto.height})`);
  
  // Write updated HTML
  fs.writeFileSync(indexPath, html, 'utf8');
  console.log(`✓ index.html updated with social preview image`);
}

// Run build
build().catch(error => {
  console.error('❌ Build failed:', error);
  process.exit(1);
});
