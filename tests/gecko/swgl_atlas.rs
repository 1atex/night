#[cfg(test)]
mod night_atlas {
    use super::*;
    use crate::internal_types::TextureCacheAllocationKind;
    use api::ImageDescriptorFlags;
    use gleam::{gl, gl::Gl};
    use std::ffi::c_void;

    extern "C" {
        #[cfg_attr(target_os = "linux", link_name = "malloc_usable_size")]
        #[cfg_attr(target_os = "windows", link_name = "_msize")]
        fn allocation_size(p: *mut c_void) -> usize;
    }
    unsafe extern "C" fn allocated(p: *const c_void) -> usize {
        if p.is_null() { 0 } else { allocation_size(p.cast_mut()) }
    }

    fn measure(config: &TextureCacheConfig, count: usize, side: i32) -> (usize, usize) {
        let mut cache = TextureCache::new(
            8192, 8192, TextureFormatPair::from(ImageFormat::RGBA8), None, config,
        );
        let gl = swgl::Context::create();
        gl.make_current();
        let mut textures = Vec::new();
        for (format, shader) in [
            (ImageFormat::RGBA8, TargetShader::Default),
            (ImageFormat::RGBA8, TargetShader::Text),
            (ImageFormat::R8, TargetShader::Text),
        ] {
            let params = CacheAllocParams {
                descriptor: ImageDescriptor::new(side, side, format, ImageDescriptorFlags::empty()),
                filter: TextureFilter::Linear,
                user_data: [0.; 4],
                uv_rect_kind: UvRectKind::Rect,
                shader,
            };
            assert!(cache.is_allowed_in_shared_cache(params.filter, &params.descriptor));
            for _ in 0..count {
                cache.allocate_from_shared_cache(&params);
            }
        }
        for allocation in cache.pending_updates().allocations {
            let TextureCacheAllocationKind::Alloc(info) = allocation.kind else {
                panic!("Unexpected atlas operation");
            };
            assert!(info.is_shared_cache);
            let format = match info.format {
                ImageFormat::R8 => gl::R8,
                ImageFormat::RGBA8 => gl::RGBA8,
                _ => panic!("Unexpected atlas format"),
            };
            let id = gl.gen_textures(1)[0];
            textures.push(id);
            gl.bind_texture(gl::TEXTURE_2D, id);
            gl.tex_storage_2d(gl::TEXTURE_2D, 1, format, info.width, info.height);
        }
        let bytes = gl.report_memory(allocated);
        gl.delete_textures(&textures);
        assert_eq!(gl.report_memory(allocated), 0);
        gl.destroy();
        (textures.len(), bytes)
    }

    #[test]
    fn sparse_and_full_atlases() {
        let original = TextureCacheConfig::DEFAULT;
        let software = original.for_renderer(true);
        let hardware = original.for_renderer(false);
        let small = TextureCacheConfig {
            color8_linear_texture_size: 512,
            color8_glyph_texture_size: 512,
            alpha8_glyph_texture_size: 512,
            ..TextureCacheConfig::DEFAULT
        };
        let compact = small.for_renderer(true);
        assert_eq!(compact.color8_linear_texture_size, 512);
        assert_eq!(compact.color8_glyph_texture_size, 512);
        assert_eq!(compact.alpha8_glyph_texture_size, 512);
        assert_eq!(hardware.color8_linear_texture_size, original.color8_linear_texture_size);
        assert_eq!(hardware.color8_glyph_texture_size, original.color8_glyph_texture_size);
        assert_eq!(hardware.alpha8_glyph_texture_size, original.alpha8_glyph_texture_size);

        for (count, side) in [(0, 32), (128, 32), (5, 512), (16, 512)] {
            let (before, baseline) = measure(&original, count, side);
            let (after, candidate) = measure(&software, count, side);
            println!("{count} entries per atlas, {side}px: {before} textures, {baseline} bytes -> {after} textures, {candidate} bytes");
            match count {
                0 => assert_eq!((baseline, candidate), (0, 0)),
                128 => {
                    assert_eq!((before, after), (3, 3));
                    assert!(baseline >= candidate + 26 * 1024 * 1024);
                }
                5 => assert_eq!((before, after), (3, 6)),
                16 => {
                    assert_eq!((before, after), (3, 12));
                    assert!(baseline.abs_diff(candidate) < 128 * 1024);
                }
                _ => unreachable!(),
            }
        }
    }
}
