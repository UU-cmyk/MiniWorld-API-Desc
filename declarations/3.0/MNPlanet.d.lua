--- @class Planet
--- 星球管理接口 Planet
local Planet = {}
_G.Planet = Planet

--- 创建星球
--- @param prefabId number @星球预制体ID
--- @param pos table @位置坐标
--- @param ttlSec number @存在时间(秒)
--- @return number @星球地图ID
function Planet:CreatePlanet(prefabId, pos, ttlSec) return 0 end

--- 预加载星球
--- @param prefabId number @星球预制体ID
--- @param pos table @位置坐标
--- @param ttlSec number @存在时间(秒)
--- @return number @星球地图ID
function Planet:PreloadPlanet(prefabId, pos, ttlSec) return 0 end

--- 释放预加载的星球
--- @param mapId number @星球地图ID
--- @param pos table @位置坐标
--- @return boolean @是否释放成功
function Planet:ReleasePreloadedPlanet(mapId, pos) return true end

--- 传送玩家到星球
--- @param uin number @玩家Uin
--- @param prefabId number @星球预制体ID
--- @param pos table @位置坐标
--- @return boolean @是否传送成功
function Planet:TeleportToPlanet(uin, prefabId, pos) return true end
