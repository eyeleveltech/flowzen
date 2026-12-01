-- More asset categories. Additive only: new values in the enum, nothing
-- renamed or removed, no row touched. Existing tags are unchanged.
ALTER TYPE "AssetCategory" ADD VALUE 'COMPUTER_ACCESSORY' BEFORE 'OTHER';
ALTER TYPE "AssetCategory" ADD VALUE 'PRINTER' BEFORE 'OTHER';
ALTER TYPE "AssetCategory" ADD VALUE 'TV_PROJECTOR' BEFORE 'OTHER';
ALTER TYPE "AssetCategory" ADD VALUE 'FIELD_MONITOR' BEFORE 'OTHER';
ALTER TYPE "AssetCategory" ADD VALUE 'DRONE' BEFORE 'OTHER';
ALTER TYPE "AssetCategory" ADD VALUE 'GRIP' BEFORE 'OTHER';
ALTER TYPE "AssetCategory" ADD VALUE 'POWER' BEFORE 'OTHER';
ALTER TYPE "AssetCategory" ADD VALUE 'STUDIO' BEFORE 'OTHER';
ALTER TYPE "AssetCategory" ADD VALUE 'FURNITURE' BEFORE 'OTHER';
ALTER TYPE "AssetCategory" ADD VALUE 'APPLIANCE' BEFORE 'OTHER';
