import * as fs from 'node:fs';

import {Config} from '../../../common/config/private/Config';
import {FaceRegion, PhotoMetadata} from '../../../common/entities/PhotoDTO';
import {VideoMetadata} from '../../../common/entities/VideoDTO';
import {RatingTypes} from '../../../common/entities/MediaDTO';
import {Logger} from '../../Logger';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore
import * as exifr from 'exifr';
import exifReader from 'exif-reader';
import sharp from 'sharp';
import * as path from 'node:path';
import {Utils, LRU} from '../../../common/Utils';
import {FFmpeg} from '../FFmpeg';
import {ExtensionDecorator} from '../extension/ExtensionDecorator';
import {DateTags} from './MetadataCreationDate';
import {GeocodeProviderRegistry, GeocodeResult} from '../database/OfflineGeocodeProvider';
import {OFFLINE_CITIES1000_PROVIDER} from '../../../common/config/private/PrivateConfig';
import {PlacesOverrides} from '../PlacesOverrides';

const {imageSizeFromFile} = require('image-size/fromFile') as typeof import('image-size/fromFile');
const LOG_TAG = '[MetadataLoader]';
// exifr returns loosely shaped tag groups (ifd0, exif, gps, iptc, xmp, ...) and types them as any itself;
// mapping every tag to a typed shape is not worth it here.
/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ExifData = any;

sharp.cache(false);

// exifr (unmaintained) leaves its FileHandle open whenever reading or parsing throws (e.g. on an empty file).
// Node 26 turns a FileHandle that the garbage collector closes into an uncaught error that crashes the app (#1408),
// so it gets closed on every error here and in MetadataLoader.parseExif().
const ExifrFsReader = exifr.fileReaders.get('fs');
exifr.fileReaders.set('fs', class extends ExifrFsReader {
  async read(): Promise<void> {
    try {
      await super.read();
    } catch (err) {
      await this['close']();
      throw err;
    }
  }

  // exifr calls fileHandle.stat(path). Node 26 rejects the string as `options`, so every chunked read throws.
  async open(): Promise<void> {
    if (this['fh'] === undefined) {
      this['fh'] = await this['fs'].open(this['input'], 'r');
      this['size'] = (await this['fh'].stat()).size;
    }
  }
});

export class MetadataLoader {

  private static readonly EMPTY_METADATA: PhotoMetadata = {
    size: {width: 0, height: 0},
    creationDate: 0,
    fileSize: 0,
  };

  /**
   * Same as exifr.parse(), but always closes the file, also when parsing throws.
   */
  private static async parseExif(fullPath: string, options: Record<string, boolean>): Promise<ExifData> {
    const exr: ExifData = new exifr.Exifr(options); // exifr's typings miss exr.file
    try {
      await exr.read(fullPath);
      return await exr.parse();
    } finally {
      await exr.file?.close();
    }
  }

  /**
   * True if exifr returned nothing but errors (with mergeOutput: false it reports them in an 'errors' section).
   */
  private static isOnlyErrors(exif: Record<string, unknown> | undefined): boolean {
    return !!exif && Array.isArray(exif['errors']) && Object.keys(exif).every(k => k === 'errors');
  }

  @ExtensionDecorator(e => e.gallery.MetadataLoader.loadVideoMetadata)
  public static async loadVideoMetadata(fullPath: string): Promise<VideoMetadata> {
    const metadata: VideoMetadata = {
      size: {
        width: 1,
        height: 1,
      },
      bitRate: 0,
      duration: 0,
      creationDate: 0,
      fileSize: 0,
      fps: 0,
    };

    try {
      const stat = fs.statSync(fullPath);
      metadata.fileSize = stat.size;
      metadata.creationDate = stat.mtime.getTime(); //Default date is file system time of last modification
    } catch (err) {
      console.log(err);
      // ignoring errors
    }
    try {


      const data = await FFmpeg.probe(fullPath);

      try {
        for (const stream of data.streams) {
          if (stream.width && stream.height) {
            metadata.size.width = stream.width;
            metadata.size.height = stream.height;

            const rotation = stream.side_data_list?.find(sd => sd.rotation !== undefined)?.rotation;
            if (
              Utils.isInt32(parseInt('' + rotation, 10)) &&
              (Math.abs(parseInt('' + rotation, 10)) / 90) % 2 === 1
            ) {
              // noinspection JSSuspiciousNameCombination
              metadata.size.width = stream.height;
              // noinspection JSSuspiciousNameCombination
              metadata.size.height = stream.width;
            }

            if (
              Utils.isInt32(Math.floor(parseFloat(stream.duration ?? '') * 1000))
            ) {
              metadata.duration = Math.floor(
                parseFloat(stream.duration ?? '') * 1000
              );
            }

            if (Utils.isInt32(parseInt(stream.bit_rate ?? '', 10))) {
              metadata.bitRate = parseInt(stream.bit_rate ?? '', 10) || null;
            }
            if (Utils.isInt32(parseInt(stream.avg_frame_rate ?? '', 10))) {
              metadata.fps = parseInt(stream.avg_frame_rate ?? '', 10) || null;
            }
            if (
              stream.tags !== undefined &&
              typeof stream.tags['creation_time'] === 'string'
            ) {
              metadata.creationDate =
                Date.parse(stream.tags['creation_time']) ||
                metadata.creationDate;
            }
            break;
          }
        }

        // For some filetypes (for instance Matroska), bitrate and duration are stored in
        // the format section, not in the stream section.

        // Only use duration from container header if necessary (stream duration is usually more accurate)
        if (
          metadata.duration === 0 &&
          data.format.duration !== undefined &&
          Utils.isInt32(Math.floor(parseFloat(data.format.duration) * 1000))
        ) {
          metadata.duration = Math.floor(parseFloat(data.format.duration) * 1000);
        }

        // Prefer bitrate from container header (includes video and audio)
        if (
          data.format.bit_rate !== undefined &&
          Utils.isInt32(parseInt(data.format.bit_rate, 10))
        ) {
          metadata.bitRate = parseInt(data.format.bit_rate, 10);
        }

        if (
          data.format.tags !== undefined &&
          typeof data.format.tags['creation_time'] === 'string'
        ) {
          metadata.creationDate =
            Date.parse(data.format.tags['creation_time']) ||
            metadata.creationDate;
        }

        // Extract Apple Live Photo Content Identifier from MOV companion videos
        if (
          data.format.tags !== undefined &&
          typeof data.format.tags['com.apple.quicktime.content.identifier'] === 'string'
        ) {
          metadata.contentIdentifier = data.format.tags['com.apple.quicktime.content.identifier'];
        }

      } catch (err) {
        Logger.silly(LOG_TAG, 'Error loading metadata for : ' + fullPath);
        Logger.silly(err);
      }
      metadata.creationDate = metadata.creationDate || 0;

      try {
        // search for sidecar and merge metadata
        const fullPathWithoutExt = path.join(path.parse(fullPath).dir, path.parse(fullPath).name);
        const sidecarPaths = [
          fullPath + '.xmp',
          fullPath + '.XMP',
          fullPathWithoutExt + '.xmp',
          fullPathWithoutExt + '.XMP',
        ];

        for (const sidecarPath of sidecarPaths) {
          if (fs.existsSync(sidecarPath)) {
            const sidecarData: ExifData = await exifr.sidecar(sidecarPath);
            if (sidecarData !== undefined) {
              // sidecar should not change the video dimension
              MetadataLoader.mapMetadata(metadata, sidecarData, false, fullPath);
            }
          }
        }
      } catch (err) {
        Logger.silly(LOG_TAG, 'Error loading sidecar metadata for : ' + fullPath);
        Logger.silly(err);
      }

    } catch (err) {
      // e.g. a recording that was cut off (no moov atom): the video is kept, but it won't play
      Logger.warn(LOG_TAG, 'Cannot read video, indexing it without metadata: ' + fullPath + ', reason: ' + String(err));
    }

    return metadata;
  }

  @ExtensionDecorator(e => e.gallery.MetadataLoader.loadPhotoMetadata)
  public static async loadPhotoMetadata(fullPath: string): Promise<PhotoMetadata> {
    const metadata: PhotoMetadata = {
      size: {width: 0, height: 0},
      creationDate: 0,
      fileSize: 0,
    };
    const exifrOptions: Record<string, boolean> = {
      tiff: true,
      xmp: true,
      icc: false,
      jfif: false, //not needed and not supported for png
      ihdr: true,
      iptc: true,
      exif: true,
      gps: true,
      makerNote: true,
      reviveValues: false, //don't convert timestamps
      translateValues: false, //don't translate orientation from numbers to strings etc.
      mergeOutput: false //don't merge output, because things like Microsoft Rating (percent) and xmp.rating will be merged
    };
    try {
      try {
        const stat = fs.statSync(fullPath);
        metadata.fileSize = stat.size;
        metadata.creationDate = stat.mtime.getTime();
      } catch {
        // ignoring errors
      }
      try {
        //read the actual image size, don't rely on tags for this
        const info = await imageSizeFromFile(fullPath);
        metadata.size = {width: info.width, height: info.height};
      } catch {
        //in case of failure, set dimensions to 0 so they may be read via tags
        metadata.size = {width: 0, height: 0};
      } finally {
        if (isNaN(metadata.size.width) || metadata.size.width == null) {
          metadata.size.width = 0;
        }
        if (isNaN(metadata.size.height) || metadata.size.height == null) {
          metadata.size.height = 0;
        }
      }

      try {
        try {
          let exif = await MetadataLoader.parseExif(fullPath, exifrOptions);
          if (MetadataLoader.isOnlyErrors(exif)) {
            // exifr reads files in chunks and fails on segments that start right before the end of the first chunk,
            // losing all metadata (https://github.com/MikeKovarik/exifr/issues/141). Reading the whole file works.
            // (options.chunked is documented, but missing from exifr's typings)
            const wholeFile: Record<string, boolean> = {...exifrOptions, chunked: false};
            exif = await MetadataLoader.parseExif(fullPath, wholeFile);
            if (MetadataLoader.isOnlyErrors(exif)) {
              // let the sharp fallback below try it
              throw new Error('exifr could not parse ' + fullPath);
            }
          }
          MetadataLoader.mapMetadata(metadata, exif, true, fullPath);
          if (exif?.makerNote) {
            const contentId = MetadataLoader.parseAppleMakerNoteContentId(exif.makerNote);
            if (contentId) {
              metadata.contentIdentifier = contentId;
            }
          }
        } catch {
          try {
            const m = await sharp(fullPath, {failOnError: false}).metadata();
            if (m.exif) {
              MetadataLoader.mapMetadata(metadata, this.mapExifReader(exifReader(m.exif)), true, fullPath);
            }
          } catch {
            // ignoring errors
          }
        }

        try {
          // search for sidecar and merge metadata
          const fullPathWithoutExt = path.join(path.parse(fullPath).dir, path.parse(fullPath).name);
          const sidecarPaths = [
            fullPath + '.xmp',
            fullPath + '.XMP',
            fullPathWithoutExt + '.xmp',
            fullPathWithoutExt + '.XMP',
          ];

          for (const sidecarPath of sidecarPaths) {
            if (fs.existsSync(sidecarPath)) {
              const sidecarData: ExifData = await exifr.sidecar(sidecarPath, exifrOptions);
              if (sidecarData !== undefined) {
                //note that since side cars are loaded last, data loaded here overwrites embedded metadata (in Pigallery2, not in the actual files)
                // sidecar should not change the image dimension
                MetadataLoader.mapMetadata(metadata, sidecarData, false, fullPath);
                break;
              }
            }
          }
        } catch (err) {
          Logger.silly(LOG_TAG, 'Error loading sidecar metadata for : ' + fullPath);
          Logger.silly(err);
        }
        if (!metadata.creationDate) {
          // creationDate can be negative, when it was created before epoch (1970)
          metadata.creationDate = 0;
        }
        if (!metadata.size.width || !metadata.size.height) {
          // neither the image nor its tags tell the size: the photo is most likely broken, but it is kept
          Logger.warn(LOG_TAG, 'Cannot read photo, indexing it without size: ' + fullPath);
        }
      } catch (err) {
        Logger.error(LOG_TAG, 'Error during reading photo: ' + fullPath);
        console.error(err);
        return MetadataLoader.EMPTY_METADATA;
      }
    } catch (err) {
      Logger.error(LOG_TAG, 'Error during reading photo: ' + fullPath);
      console.error(err);
      return MetadataLoader.EMPTY_METADATA;
    }
    return metadata;
  }

  private static mapMetadata(metadata: PhotoMetadata | VideoMetadata, exif: ExifData, mapDimension = true, fullPath?: string) {
    //replace adobe xap-section with xmp to reuse parsing
    if (Object.hasOwn(exif, 'xap')) {
      exif['xmp'] = exif['xap'];
      delete exif['xap'];
    }
    const orientation = MetadataLoader.getOrientation(exif);
    if (mapDimension) {
      MetadataLoader.mapImageDimensions(metadata, exif, orientation);
    }
    MetadataLoader.mapKeywords(metadata, exif);
    MetadataLoader.mapTitle(metadata, exif);
    MetadataLoader.mapCaption(metadata, exif);
    MetadataLoader.mapTimestampAndOffset(metadata, exif);
    MetadataLoader.mapCameraData(metadata, exif);
    MetadataLoader.mapGPS(metadata, exif);
    MetadataLoader.mapToponyms(metadata, exif, fullPath);
    MetadataLoader.mapRating(metadata, exif);
    if (Config.Faces.enabled) {
      MetadataLoader.mapFaces(metadata, exif, orientation);
    }
  }

  private static getOrientation(exif: ExifData): number {
    let orientation = 1; //Orientation 1 is normal
    if (exif.ifd0?.Orientation != undefined) {
      orientation = parseInt(String(exif.ifd0.Orientation), 10);
    } else if (exif.tiff?.Orientation != undefined) {
      // Fallback to tiff.Orientation for XMP sidecars
      orientation = parseInt(String(exif.tiff.Orientation), 10);
    }
    return orientation;
  }

  private static mapImageDimensions(metadata: PhotoMetadata, exif: ExifData, orientation: number) {
    if (metadata.size.width <= 0) {
      metadata.size.width = exif.ifd0?.ImageWidth || exif.exif?.ExifImageWidth || metadata.size.width;
    }
    if (metadata.size.height <= 0) {
      metadata.size.height = exif.ifd0?.ImageHeight || exif.exif?.ExifImageHeight || metadata.size.height;
    }
    metadata.size.height = Math.max(metadata.size.height, 1); //ensure height dimension is positive
    metadata.size.width = Math.max(metadata.size.width, 1); //ensure the width dimension is positive

    //we need to switch width and height for images that are rotated sideways
    if (4 < orientation) { //Orientation is sideways (rotated 90% or 270%)
      // noinspection JSSuspiciousNameCombination
      const height = metadata.size.width;
      // noinspection JSSuspiciousNameCombination
      metadata.size.width = metadata.size.height;
      metadata.size.height = height;
    }
  }

  private static mapKeywords(metadata: PhotoMetadata, exif: ExifData) {
    if (exif.dc &&
      exif.dc.subject &&
      exif.dc.subject.length > 0) {
      const subj = Array.isArray(exif.dc.subject) ? exif.dc.subject : [exif.dc.subject];
      if (metadata.keywords === undefined) {
        metadata.keywords = [];
      }
      for (const kw of subj) {
        if (metadata.keywords.indexOf(kw) === -1) {
          metadata.keywords.push(kw);
        }
      }
    }
    if (exif.iptc &&
      exif.iptc.Keywords &&
      exif.iptc.Keywords.length > 0) {
      const subj = Array.isArray(exif.iptc.Keywords) ? exif.iptc.Keywords : [exif.iptc.Keywords];
      if (metadata.keywords === undefined) {
        metadata.keywords = [];
      }
      for (let kw of subj) {
        kw = Utils.asciiToUTF8(kw);
        if (metadata.keywords.indexOf(kw) === -1) {
          metadata.keywords.push(kw);
        }
      }
    }
  }

  private static mapTitle(metadata: PhotoMetadata, exif: ExifData) {
    metadata.title = exif.dc?.title?.value || Utils.asciiToUTF8(exif.iptc?.ObjectName) || metadata.title || exif.photoshop?.Headline || exif.acdsee?.caption; //acdsee caption holds the title when data is saved by digikam. Used as last resort if iptc and dc do not contain the data
  }

  private static mapCaption(metadata: PhotoMetadata, exif: ExifData) {
    metadata.caption = exif.dc?.description?.value || Utils.asciiToUTF8(exif.iptc?.Caption) || metadata.caption || exif.ifd0?.ImageDescription || exif.exif?.UserComment?.value || exif.Iptc4xmpCore?.ExtDescrAccessibility?.value || exif.acdsee?.notes;
  }

  private static mapTimestampAndOffset(metadata: PhotoMetadata, exif: ExifData) {
    //This method looks for date tags matching the priorized list 'DateTags' of 'MetadataCreationDate'
    let ts: string | undefined = undefined;
    let offset: string | undefined = undefined;
    for (let i = 0; i < DateTags.length; i++) {
      const [mainpath, extrapath, extratype] = DateTags[i];
      [ts, offset] = extractTSAndOffset(mainpath, extrapath, extratype);
      if (ts) {
        if (!offset) { //We don't have the offset from the timestamp or from extra tag, let's see if we can find it in another way
          //Check the explicit offset tags. Otherwise calculate from GPS
          offset = exif.exif?.OffsetTimeOriginal || exif.exif?.OffsetTimeDigitized || exif.exif?.OffsetTime || Utils.getTimeOffsetByGPSStamp(ts, exif.exif?.GPSTimeStamp, exif.gps);
        }
        if (!offset) { //still no offset? let's look for a timestamp with offset in the rest of the DateTags list
          const [tsonly] = Utils.splitTimestampAndOffset(ts);
          for (let j = i + 1; j < DateTags.length; j++) {
            const [exts, exOffset] = extractTSAndOffset(DateTags[j][0], DateTags[j][1], DateTags[j][2]);
            const tsonlyMS = Utils.timestampToMS(tsonly);
            const extsMS = Utils.timestampToMS(exts);
            if (exts && exOffset && tsonlyMS !== undefined && extsMS !== undefined && Math.abs(tsonlyMS - extsMS) < 30000) {
              //if there is an offset and the found timestamp is within 30 seconds of the extra timestamp, we will use the offset from the found timestamp
              offset = exOffset;
              break;
            }
          }
        }
        break; //timestamp is found, look no further
      }
    }
    metadata.creationDate = Utils.timestampToMS(ts, offset) || metadata.creationDate;
    metadata.creationDateOffset = offset || metadata.creationDateOffset;
    //---- End of mapTimestampAndOffset logic ----

    //---- Helper functions for mapTimestampAndOffset ----
    function getValue(exif: ExifData, path: string | undefined): ExifData {
      if (!path) {
        return undefined;
      }
      const pathElements = path.split('.');
      let currentObject: ExifData = exif;
      for (const pathElm of pathElements) {
        const tmp = currentObject[pathElm];
        if (tmp === undefined) {
          return undefined;
        }
        currentObject = tmp;
      }
      return currentObject;
    }

    function extractTSAndOffset(mainpath: string, extrapath: string | undefined, extratype: string | undefined): [string | undefined, string | undefined] {
      let offset: string | undefined = undefined;
      //line below is programmatic way of finding a timestamp in the exif object. For example "xmp.CreateDate", from the DateTags list
      //ts = exif.xmp?.CreateDate
      let ts: string | undefined = getValue(exif, mainpath);
      if (ts) {
        if (!extratype || extratype == 'O') { //offset can be in the timestamp itself
          [ts, offset] = Utils.splitTimestampAndOffset(ts);
          if (extratype == 'O' && !offset) { //offset in the extra tag and not already extracted from main tag
            offset = getValue(exif, extrapath);
          }
        } else if (extratype == 'T') { //date only in main tag, time in the extra tag
          [ts, offset] = Utils.splitTimestampAndOffset(Utils.toIsoTimestampString(ts, getValue(exif, extrapath)));
        }
      }
      return [ts, offset];
    }

    //Pads hours and minutes with leading zeroes if needed
    function normalizeOffset(o: string | undefined): string | undefined {
      // Undefined when neither the timestamp nor any helper tag carried an
      // offset (common in video XMP sidecars). Returning undefined lets the
      // outer mapMetadata pipeline keep running for downstream mappers (GPS,
      // toponyms, etc.) instead of throwing on `undefined.replace`.
      return o == null ? o : o.replace(/^([+-]?)(\d):/, "$10$2:");
    }


  }

  private static mapCameraData(metadata: PhotoMetadata, exif: ExifData) {
    metadata.cameraData = metadata.cameraData || {};
    metadata.cameraData.make = exif.ifd0?.Make || exif.tiff?.Make || metadata.cameraData.make;

    metadata.cameraData.model = exif.ifd0?.Model || exif.tiff?.Model || metadata.cameraData.model;

    metadata.cameraData.lens = exif.exif?.LensModel || exif.exifEX?.LensModel || metadata.cameraData.lens;

    if (exif.exif) {
      if (Utils.isUInt32(exif.exif.ISO)) {
        metadata.cameraData.ISO = parseInt('' + exif.exif.ISO, 10);
      }
      if (Utils.isFloat32(exif.exif.FocalLength)) {
        metadata.cameraData.focalLength = parseFloat(
          '' + exif.exif.FocalLength
        );
      }
      if (Utils.isFloat32(exif.exif.ExposureTime)) {
        metadata.cameraData.exposure = parseFloat(
          parseFloat('' + exif.exif.ExposureTime).toFixed(6)
        );
      }
      if (Utils.isFloat32(exif.exif.FNumber)) {
        metadata.cameraData.fStop = parseFloat(
          parseFloat('' + exif.exif.FNumber).toFixed(2)
        );
      }
    }
    Utils.removeNullOrEmptyObj(metadata.cameraData);
    if (Object.keys(metadata.cameraData).length === 0) {
      delete metadata.cameraData;
    }
  }

  private static mapGPS(metadata: PhotoMetadata, exif: ExifData) {
    try {
      if (exif.gps || (exif.exif && exif.exif.GPSLatitude && exif.exif.GPSLongitude)) {
        metadata.positionData = metadata.positionData || {};
        metadata.positionData.GPSData = metadata.positionData.GPSData || {};

        metadata.positionData.GPSData.longitude = Utils.isFloat32(exif.gps?.longitude) ? exif.gps.longitude : Utils.xmpExifGpsCoordinateToDecimalDegrees(exif.exif?.GPSLongitude);
        metadata.positionData.GPSData.latitude = Utils.isFloat32(exif.gps?.latitude) ? exif.gps.latitude : Utils.xmpExifGpsCoordinateToDecimalDegrees(exif.exif?.GPSLatitude);

        // malformed EXIF can produce NaN or out-of-range values; those would break the DB save
        const lon = metadata.positionData.GPSData.longitude;
        const lat = metadata.positionData.GPSData.latitude;
        metadata.positionData.GPSData.longitude = lon !== undefined && Number.isFinite(lon) && Math.abs(lon) <= 180 ? parseFloat(lon.toFixed(6)) : undefined;
        metadata.positionData.GPSData.latitude = lat !== undefined && Number.isFinite(lat) && Math.abs(lat) <= 90 ? parseFloat(lat.toFixed(6)) : undefined;
      }
    } catch (err) {
      Logger.error(LOG_TAG, 'Error during reading of GPS data: ' + String(err));
    } finally {
      if (metadata.positionData) {
        Utils.removeNullOrEmptyObj(metadata.positionData);
        if (Object.keys(metadata.positionData).length === 0) {
          delete metadata.positionData;
        }
      }
    }
  }

  private static mapToponyms(metadata: PhotoMetadata, exif: ExifData, fullPath?: string) {
    metadata.positionData = metadata.positionData || {};
    // IPTC IIM + XMP-photoshop (existing source layers).
    metadata.positionData.country = Utils.asciiToUTF8(exif.iptc?.Country) || Utils.decodeHTMLChars(exif.photoshop?.Country);
    metadata.positionData.state = Utils.asciiToUTF8(exif.iptc?.State) || Utils.decodeHTMLChars(exif.photoshop?.State);
    metadata.positionData.city = Utils.asciiToUTF8(exif.iptc?.City) || Utils.decodeHTMLChars(exif.photoshop?.City);

    // XMP IPTC Extension (Iptc4xmpExt) — standards-compliant fallback, always on.
    if (!metadata.positionData.country) {
      metadata.positionData.country = MetadataLoader.xmpStringValue(exif.Iptc4xmpExt?.CountryName);
    }
    if (!metadata.positionData.state) {
      metadata.positionData.state = MetadataLoader.xmpStringValue(exif.Iptc4xmpExt?.ProvinceState);
    }
    if (!metadata.positionData.city) {
      metadata.positionData.city = MetadataLoader.xmpStringValue(exif.Iptc4xmpExt?.City);
    }

    // digiKam hierarchical Places/... tags — opt-in.
    if (Config.Indexing.PhotoLocation?.DigikamPlacesTagEnabled) {
      MetadataLoader.applyDigikamPlacesTag(metadata, exif, fullPath);
    }

    // Offline reverse-geocode GPS → country/state/city when text is still
    // empty (controlled by Indexing.PhotoLocation.ReverseGeocodeEnabled).
    if (Config.Indexing.PhotoLocation?.ReverseGeocodeEnabled
      && metadata.positionData?.GPSData?.latitude != null
      && metadata.positionData?.GPSData?.longitude != null
      && (!metadata.positionData.country
        || !metadata.positionData.state
        || !metadata.positionData.city)) {
      MetadataLoader.applyReverseGeocode(metadata, fullPath);
    }

    Utils.removeNullOrEmptyObj(metadata.positionData);
    if (Object.keys(metadata.positionData).length === 0) {
      delete metadata.positionData;
    }
  }

  private static reverseGeocodeCache = new LRU<GeocodeResult | null>(500);

  // Called by GalleryResetJob (via IndexingManager.resetDB) so the next pass
  // doesn't get yesterday's answers back from the in-process cache. The
  // bundled cities1000 SQLite handle on the provider stays open — it's
  // read-only reference data, nothing to clear.
  public static clearCaches(): void {
    MetadataLoader.reverseGeocodeCache = new LRU<GeocodeResult | null>(500);
  }

  private static applyReverseGeocode(metadata: PhotoMetadata, fullPath?: string) {
    const lat = metadata.positionData.GPSData.latitude;
    const lon = metadata.positionData.GPSData.longitude;
    // Round to ~1 km cell — neighbouring photos share the same cache entry.
    const cacheKey = `${lat.toFixed(2)},${lon.toFixed(2)}`;
    let hit = MetadataLoader.reverseGeocodeCache.get(cacheKey);
    if (hit === undefined) {
      const provider = GeocodeProviderRegistry.get(OFFLINE_CITIES1000_PROVIDER);
      hit = (provider && provider.reverse(lat, lon, fullPath)) || null;
      MetadataLoader.reverseGeocodeCache.set(cacheKey, hit);
    }
    if (!hit) return;
    if (!metadata.positionData.country && hit.country) {
      metadata.positionData.country = hit.country;
    }
    if (!metadata.positionData.state && hit.state) {
      metadata.positionData.state = hit.state;
    }
    if (!metadata.positionData.city && hit.city) {
      metadata.positionData.city = hit.city;
    }
  }

  private static xmpStringValue(v: any): string | undefined {
    if (v == null) return undefined;
    if (typeof v === 'string') return Utils.decodeHTMLChars(v) || undefined;
    if (typeof v === 'object' && v.value !== undefined) {
      return Utils.decodeHTMLChars(String(v.value)) || undefined;
    }
    return Utils.decodeHTMLChars(String(v)) || undefined;
  }

  // Read digiKam `Places/...` paths from hierarchical XMP namespaces, pick
  // the longest path, and fill empty country/state/city per the depth-aware
  // mapping documented inline below. Also applies the manual-GPS override
  // map (places_overrides.json) when one is loaded.
  private static applyDigikamPlacesTag(metadata: PhotoMetadata, exif: any, fullPath?: string) {
    if (metadata.positionData.country
      && metadata.positionData.state
      && metadata.positionData.city) {
      return;
    }
    const paths: string[][] = [];
    const collect = (raw: any, sep: string) => {
      if (!raw) return;
      const arr = Array.isArray(raw) ? raw : [raw];
      for (const entry of arr) {
        if (typeof entry !== 'string') continue;
        const segs = entry.split(sep).filter(s => s.length > 0);
        if (segs.length < 2 || segs[0] !== 'Places') continue;
        paths.push(segs.slice(1));
      }
    };
    collect(exif.digiKam?.TagsList, '/');
    if (paths.length === 0) {
      // Lowercase 'h'. exifr returns XMP property names verbatim and the
      // Lightroom schema defines lr:hierarchicalSubject, so the capitalised
      // spelling silently matched nothing. mapKeywords() a few hundred lines
      // up already reads the correct key.
      collect(exif.lr?.hierarchicalSubject, '|');
    }
    if (paths.length === 0) return;
    // Pick the longest path; tie-break by lexicographic order of the joined
    // path so the same input always produces the same output (otherwise the
    // first-tag-wins behaviour depends on the loader's iteration order).
    let longest = paths[0];
    for (const p of paths) {
      if (p.length > longest.length
        || (p.length === longest.length && p.join('/') < longest.join('/'))) {
        longest = p;
      }
    }
    // Per-Places-path manual GPS pin from places_overrides.json. Looked up
    // against the longest path (the same one the depth-aware mapping below
    // uses for country/state/city). Soft override only — fills GPS when
    // missing, never overwrites. The city slot is intentionally NOT
    // rewritten, to keep position-search consistent across all photos
    // sharing the same Places path.
    const placesPath = 'Places/' + longest.join('/');
    const override = PlacesOverrides.get().lookup(placesPath);
    if (override) {
      metadata.positionData.GPSData = metadata.positionData.GPSData || {};
      const hadLat = metadata.positionData.GPSData.latitude != null;
      const hadLon = metadata.positionData.GPSData.longitude != null;
      if (!hadLat && !hadLon) {
        metadata.positionData.GPSData.latitude = parseFloat(override.lat.toFixed(6));
        metadata.positionData.GPSData.longitude = parseFloat(override.lon.toFixed(6));
        Logger.debug('[PlacesOverrides]',
          `${fullPath ?? '<unknown>'} — pinned to (${override.lat}, ${override.lon}) via ${placesPath}`);
      } else {
        Logger.debug('[PlacesOverrides]',
          `${fullPath ?? '<unknown>'} — override for ${placesPath} skipped; photo already has GPS`);
      }
    }
    // Depth-aware mapping:
    //   1 → country
    //   2 → country + (state OR city — disambiguated below)
    //   3 → country + state + city
    //   ≥4 → country + state + city (segments 3+ dropped)
    //
    // For depth-2 (`Places/X/Y`), digiKam's own metadata-mode behaviour
    // writes Y as the city. But user libraries also legitimately use depth-2
    // as country+state (e.g. `Places/United States/Illinois`). When the
    // offline cities database is available, ask it whether Y is a known
    // admin1 (state) of country X — if yes, slot Y into state; otherwise
    // fall back to city. The provider swallows its own errors and returns
    // false on a missing/corrupted DB, so no outer try/catch is needed.
    const country = longest[0];
    let state: string | undefined;
    let city: string | undefined;
    if (longest.length === 2) {
      const second = longest[1];
      const provider = GeocodeProviderRegistry.get(OFFLINE_CITIES1000_PROVIDER);
      if (provider?.isAdmin1?.(country, second)) {
        state = second;
      } else {
        city = second;
        Logger.debug('[DigikamPlaceImport]',
          `${fullPath ?? '<unknown>'} — depth-2 tag 'Places/${country}/${second}': `
          + `'${second}' is not a known admin1 of ${country}; storing as city`);
      }
    } else if (longest.length >= 3) {
      state = longest[1];
      city = longest[2];
    }
    if (!metadata.positionData.country) {
      metadata.positionData.country = country;
    }
    if (!metadata.positionData.state && state) {
      metadata.positionData.state = state;
    }
    if (!metadata.positionData.city && city) {
      metadata.positionData.city = city;
    }
  }

  private static mapRating(metadata: PhotoMetadata, exif: ExifData) {
    if (exif.xmp &&
      exif.xmp.Rating !== undefined) {
      const rting = Math.round(exif.xmp.Rating);
      if (rting <= 0) {
        //We map all ratings below 0 to 0. Lightroom supports value -1, but most other tools (including this) don't.
        //Rating 0 means "unrated" according to adobe's spec, so we delete the attribute in pigallery for the same effect
        delete metadata.rating;
      } else if (rting > 5) { //map all ratings above 5 to 5
        metadata.rating = 5;
      } else {
        metadata.rating = (rting as RatingTypes);
      }
    }
  }

  private static mapFaces(metadata: PhotoMetadata, exif: ExifData, orientation: number) {
    //xmp."mwg-rs" section
    if (exif['mwg-rs'] &&
      exif['mwg-rs'].Regions) {
      const faces: FaceRegion[] = [];
      const regionListVal = Array.isArray(exif['mwg-rs'].Regions.RegionList) ? exif['mwg-rs'].Regions.RegionList : [exif['mwg-rs'].Regions.RegionList];
      if (regionListVal) {
        for (const regionRoot of regionListVal) {
          let type;
          let name;
          let box;
          const createFaceBox = (
            w: string,
            h: string,
            x: string,
            y: string
          ) => {
            if (4 < orientation) { //roation is sidewards (90 or 270 degrees)
              [x, y] = [y, x];
              [w, h] = [h, w];
            }
            let swapX = 0;
            let swapY = 0;
            switch (orientation) {
              case 2: //TOP RIGHT (Mirror horizontal):
              case 6: //RIGHT TOP (Rotate 90 CW)
                swapX = 1;
                break;
              case 3: // BOTTOM RIGHT (Rotate 180)
              case 7: // RIGHT BOTTOM (Mirror horizontal and rotate 90 CW)
                swapX = 1;
                swapY = 1;
                break;
              case 4: //BOTTOM_LEFT (Mirror vertical)
              case 8: //LEFT_BOTTOM (Rotate 270 CW)
                swapY = 1;
                break;
            }
            // converting ratio to px
            return {
              width: Math.round(parseFloat(w) * metadata.size.width),
              height: Math.round(parseFloat(h) * metadata.size.height),
              left: Math.round(Math.abs(parseFloat(x) - swapX) * metadata.size.width),
              top: Math.round(Math.abs(parseFloat(y) - swapY) * metadata.size.height),
            };
          };
          /* Adobe Lightroom based face region structure */
          if (
            regionRoot &&
            regionRoot['rdf:Description'] &&
            regionRoot['rdf:Description'] &&
            regionRoot['rdf:Description']['mwg-rs:Area']
          ) {
            const region = regionRoot['rdf:Description'];
            const regionBox = region['mwg-rs:Area'].attributes;

            name = region['mwg-rs:Name'];
            type = region['mwg-rs:Type'];
            box = createFaceBox(
              regionBox['stArea:w'],
              regionBox['stArea:h'],
              regionBox['stArea:x'],
              regionBox['stArea:y']
            );
            /* Load exiftool edited face region structure, see github issue #191 */
          } else if (
            regionRoot &&
            regionRoot.Name &&
            regionRoot.Type &&
            regionRoot.Area
          ) {
            const regionBox = regionRoot.Area;
            name = regionRoot.Name;
            type = regionRoot.Type;
            box = createFaceBox(
              regionBox.w,
              regionBox.h,
              regionBox.x,
              regionBox.y
            );
          }

          if (type !== 'Face' || !name || !box) {
            continue;
          }

          // convert center base box to corner based box
          box.left = Math.round(Math.max(0, box.left - box.width / 2));
          box.top = Math.round(Math.max(0, box.top - box.height / 2));

          name = Utils.decodeHTMLChars(name);

          faces.push({name, box});
        }
      }
      if (faces.length > 0) {
        metadata.faces = faces; // save faces
        const keywords = metadata.keywords;
        if (Config.Faces.keywordsToPersons && keywords) {
          // remove faces from keywords
          metadata.faces.forEach((f) => {
            const index = keywords.indexOf(f.name);
            if (index !== -1) {
              keywords.splice(index, 1);
            }
          });
        }
      }
    }
  }

  private static mapExifReader(exif: exifReader.Exif): ExifData {
    if (!exif) {
      return {};
    }

    const result: ExifData = {};

    // Map Image tags to ifd0 (this is where exifr puts TIFF/IFD0 data)
    if (exif.Image) {
      result.ifd0 = {...exif.Image};
      // Convert Date objects to ISO strings for consistency with exifr
      if (result.ifd0.DateTime instanceof Date) {
        // Remove the 'Z' suffix and format as YYYY-MM-DD HH:MM:SS
        const isoString = result.ifd0.DateTime.toISOString();
        result.ifd0.DateTime = isoString.substring(0, 10) + ' ' + isoString.substring(11, 19);
      }
    }

    // Map Photo tags to exif (this is where exifr puts EXIF data)
    if (exif.Photo) {
      result.exif = {...exif.Photo};
      // Convert Date objects to ISO strings without 'Z' suffix, format as YYYY-MM-DD HH:MM:SS
      // The offset will be added from OffsetTimeOriginal/OffsetTimeDigitized by mapTimestampAndOffset
      if (result.exif.DateTimeOriginal instanceof Date) {
        const isoString = result.exif.DateTimeOriginal.toISOString();
        result.exif.DateTimeOriginal = isoString.substring(0, 10) + ' ' + isoString.substring(11, 19);
      }
      if (result.exif.DateTimeDigitized instanceof Date) {
        const isoString = result.exif.DateTimeDigitized.toISOString();
        result.exif.DateTimeDigitized = isoString.substring(0, 10) + ' ' + isoString.substring(11, 19);
      }
    }

    // Map GPSInfo to both gps (with calculated decimal degrees) and exif (with raw data)
    if (exif.GPSInfo) {
      // Add raw GPS data to exif section (for fallback parsing in mapGPS)
      if (!result.exif) {
        result.exif = {};
      }

      // Copy GPS arrays to exif section for xmpExifGpsCoordinateToDecimalDegrees parsing
      if (exif.GPSInfo.GPSLatitude) {
        result.exif.GPSLatitude = exif.GPSInfo.GPSLatitude;
      }
      if (exif.GPSInfo.GPSLongitude) {
        result.exif.GPSLongitude = exif.GPSInfo.GPSLongitude;
      }

      // Create gps section with decimal degrees (preferred by mapGPS)
      result.gps = {};

      // Convert GPS coordinates from [degrees, minutes, seconds] to decimal degrees
      if (exif.GPSInfo.GPSLatitude && exif.GPSInfo.GPSLatitudeRef) {
        const lat = exif.GPSInfo.GPSLatitude;
        let latitude = lat[0] + lat[1] / 60 + lat[2] / 3600;
        if (exif.GPSInfo.GPSLatitudeRef === 'S') {
          latitude = -latitude;
        }
        result.gps.latitude = latitude;
      }

      if (exif.GPSInfo.GPSLongitude && exif.GPSInfo.GPSLongitudeRef) {
        const lon = exif.GPSInfo.GPSLongitude;
        let longitude = lon[0] + lon[1] / 60 + lon[2] / 3600;
        if (exif.GPSInfo.GPSLongitudeRef === 'W') {
          longitude = -longitude;
        }
        result.gps.longitude = longitude;
      }

      // Map altitude if present
      if (exif.GPSInfo.GPSAltitude !== undefined) {
        result.gps.altitude = exif.GPSInfo.GPSAltitude;
        if (exif.GPSInfo.GPSAltitudeRef === 1) {
          result.gps.altitude = -result.gps.altitude;
        }
      }
    }

    return result;
  }

  /**
   * Parse Apple MakerNote IFD to extract ContentIdentifier (tag 0x0011).
   *
   * Apple MakerNote format:
   *   - Header: "Apple iOS\0" (10 bytes) + 2-byte version
   *   - Byte order marker: "MM" (big-endian) or "II" (little-endian)
   *   - Standard TIFF IFD: 2-byte entry count, then 12-byte entries
   *   - Each IFD entry: tag(2) + type(2) + count(4) + value/offset(4)
   *
   * Tag reference: ExifTool Apple.pm by Phil Harvey
   * (https://github.com/exiftool/exiftool)
   */
  static parseAppleMakerNoteContentId(makerNote: unknown): string | undefined {
    try {
      let buf: Buffer;
      if (Buffer.isBuffer(makerNote)) {
        buf = makerNote;
      } else if (makerNote instanceof Uint8Array) {
        buf = Buffer.from(makerNote);
      } else {
        return undefined;
      }

      const APPLE_HEADER = 'Apple iOS\0';
      if (buf.length < 14 || buf.toString('ascii', 0, 10) !== APPLE_HEADER) {
        return undefined;
      }

      // Byte order at offset 12-13
      const byteOrder = buf.toString('ascii', 12, 14);
      const bigEndian = byteOrder === 'MM';
      if (!bigEndian && byteOrder !== 'II') {
        return undefined;
      }

      const readU16 = bigEndian
        ? (offset: number) => buf.readUInt16BE(offset)
        : (offset: number) => buf.readUInt16LE(offset);
      const readU32 = bigEndian
        ? (offset: number) => buf.readUInt32BE(offset)
        : (offset: number) => buf.readUInt32LE(offset);

      // IFD starts at offset 14
      const ifdOffset = 14;
      if (buf.length < ifdOffset + 2) {
        return undefined;
      }
      const entryCount = readU16(ifdOffset);
      const entriesStart = ifdOffset + 2;

      for (let i = 0; i < entryCount; i++) {
        const entryOffset = entriesStart + i * 12;
        if (entryOffset + 12 > buf.length) {
          break;
        }
        const tag = readU16(entryOffset);
        if (tag !== 0x0011) {
          continue;
        }
        // TIFF type 2 = ASCII
        const count = readU32(entryOffset + 4);
        let strBuf: Buffer;
        if (count <= 4) {
          strBuf = buf.subarray(entryOffset + 8, entryOffset + 8 + count);
        } else {
          const valOffset = readU32(entryOffset + 8);
          if (valOffset + count > buf.length) {
            return undefined;
          }
          strBuf = buf.subarray(valOffset, valOffset + count);
        }
        // Strip null terminator
        let str = strBuf.toString('ascii');
        if (str.endsWith('\0')) {
          str = str.slice(0, -1);
        }
        return str.trim() || undefined;
      }
    } catch (err) {
      Logger.silly(LOG_TAG, 'Error parsing Apple MakerNote: ' + String(err));
    }
    return undefined;
  }
}
